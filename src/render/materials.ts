// Material system: uploads TextureDescs, writes one parameter block per
// material into a storage array, and creates one group-1 bind group per
// distinct texture set and sampler state (one sampler per state, kept by the
// engine). A material resolves to (bind group, parameter slot, pipeline
// variant); instances carry the slot, draws carry the bind group.

import { fail } from '../core/assert.ts';
import { compose as composeUv, invert as invertUv, isIdentity as isIdentityUv, tangentFrame } from '../core/math/uv-affine.ts';
import type { MaterialClearcoat, MaterialDesc, MaterialGlass, MaterialSampler, MaterialSpecular, TextureSlot } from '../scene-contract/content-types.ts';
import { FEATURE_SECONDARY_UV } from '../scene-contract/geometry-features.ts';
import { DIELECTRIC_F0 } from './brdf.ts';
import { resolveMaterial, type ResolvedMaterial } from './content-defaults.ts';
import type { FogSpace } from './fog.ts';
import type { HookParam } from './hooks.ts';
import {
  MATERIAL_FLOATS, MA_NORMAL_LINEAR, MA_NORMAL_OFFSET, MA_ORM_LINEAR, MA_ORM_OFFSET, MB_EMISSIVE_LINEAR, MB_EMISSIVE_OFFSET,
  MB_NORMAL_FRAME, MB_NORMAL_HANDED, MP_BASE_LINEAR, MP_BASE_OFFSET, MS_FACTOR, MS_UV_LINEAR, MS_UV_OFFSET, M_BASE_COLOR, M_EMISSIVE, M_PBR,
  MG_ATTENUATION, MG_DISPERSION, MG_FACTORS, MG_SCALE, MG_THICKNESS_LINEAR, MG_THICKNESS_OFFSET, MG_TRANSMISSION_LINEAR, MG_TRANSMISSION_OFFSET,
  MS_COLOR_UV_LINEAR, MS_COLOR_UV_OFFSET, M_SECONDARY_SLOTS, REGION_HOOK, REGION_SECONDARY_UV, UV1_SPECULAR_COLOR,
  REGION_BASE_PLACEMENT, REGION_GLASS, REGION_GLASS_PLACEMENT, REGION_PLACEMENT_A, REGION_PLACEMENT_B, REGION_SPECULAR, materialRegions,
} from './material-layout.ts';

export { FEATURE_COLORS, FEATURE_MORPH, FEATURE_SECONDARY_UV, geometryFeatures } from '../scene-contract/geometry-features.ts';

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
  // A lobe is drawn on the specular text, whose dielectric terms it changes (shaders/lobes.wgsl.ts).
  if (!s && !hasGlass(m) && (m.ior === undefined || m.ior === 1.5) && materialFeatures2(m) === 0) return 0;
  const weight = has(s?.strengthTexture), color = has(s?.colorTexture);
  return weight ? (color ? SPECULAR_BOTH_MAPS : SPECULAR_WEIGHT_MAP) : color ? SPECULAR_COLOR_MAP : SPECULAR_FACTORS;
}

/*
 * The feature word (ARCHITECTURE §20, Material features): two 32-bit words per material on a geometry. The first is
 * the OR of the material's half (materialFeatures) and the geometry's (geometryFeatures); the second
 * (materialFeatures2) is the material's alone: geometry has no bit in it. It selects the forward pipeline's
 * module, layouts and override constants; forward-pipelines.ts gives every word an index for the engine's life,
 * and the variant number is index × 12 + base variant.
 *   bits 0–7    the texture set (TEX_*, UVX_*, UNLIT; materialTextures)          material
 *   bit 8       vertex colours in uv.zw (MeshDesc.vertexColors)                  geometry
 *   bits 9–11   the specular state (SPECULAR_*, 0–4; materialSpecular)          material
 *   bits 12–15  glass, transmission map, thickness map, blended stand-in      material
 *   bit 16      channel-dependent refraction for exact glass                   material
 *   bits 17–20  KHR_materials_clearcoat: the coat, its strength, roughness and normal maps (FEATURE_CLEARCOAT*) material
 *   bit 21      baked impostor (FEATURE_IMPOSTOR)                           material
 *   bit 22      volume attenuation (FEATURE_VOLUME_FADE)                     material
 *   bit 23      unassigned
 *   bit 24      an animated base-colour placement (FEATURE_BASE_UV)               material
 *   bit 25      morph targets (MeshDesc.morph)                                    geometry
 *   bit 26      fog (SceneOptions.fog, unless MaterialDesc.fog is false)          scene and material
 *   bit 27      additive blending (MaterialDesc.alphaMode 'additive')            material
 *   bit 28      forward pass writes display sRGB (SceneOptions.fog.space 'srgb') scene
 *   bit 29      independent secondary material UVs                             geometry
 *   bit 30      per-axis instance scale: the stretch twin rows (FEATURE_STRETCH)  geometry
 *   bit 31      a mirrored stretch, front faces clockwise (FEATURE_MIRROR)        geometry
 * The second word:
 *   bit 0       a KHR lobe: sheen, anisotropy, iridescence or diffuse roughness (FEATURE_LOBES)  material
 *   bits 1–6    the lobes' maps the pipeline samples (LOBE_MAP_SHIFT, lobe-layout.ts)                material
 *   bit 7       the sheen roughness map is the colour map's texture                               material
 *   bit 8       the iridescence thickness map is the strength map's texture                       material
 *   bits 9–11   reserved for the lobes
 *   bits 12–31  unassigned
 * A second word of 0 leaves every module, pipeline name, program key and group key what the first word alone gives.
 * Words with no bits above bit 11 and a second word of 0 use the word itself as the feature table index. Bit 31 makes the word negative as a JavaScript
 * int32; the table (forward-variants.ts) stores words as int32 and only masks them, never compares them.
 */
/** The texture set's bits. */
export const FEATURE_TEXTURES = 0xff;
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
 * variants draw with the coat text of their module (MODULE_CLEARCOAT, shaders/coat.wgsl.ts) and the coat group-1
 * layout (GROUP_CLEARCOAT). Over glass, the WebGPU layout keeps the coat's maps at 19–21 and leaves out the optional maps
 * the word does not sample (groupFeatures, GROUP_ABSENT_SHIFT); WebGL 2 binds them at the hook textures' units
 * (gl/coat-glass.ts). A material without a coat keeps its word and its pipeline.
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
export const FEATURE_VOLUME_FADE = 1 << 22;
// Bit 23 is available. New flags belong in the second word (materialFeatures2).

/** The impostor bit of a material's word. */
export function impostorFeatures(m: MaterialDesc): number {
  return m.impostor !== undefined && m.impostor !== null ? FEATURE_IMPOSTOR : 0;
}

/** The coat of a material that has one drawn: lit, with a factor above 0. Null otherwise. */
export function materialCoat(m: MaterialDesc): MaterialClearcoat | null {
  const c = m.clearcoat;
  return m.unlit !== true && c !== undefined && c !== null && (c.strength ?? 0) > 0 ? c : null;
}

/** The coat bits (FEATURE_CLEARCOAT*) of a material's word. */
export function clearcoatFeatures(m: MaterialDesc): number {
  const c = materialCoat(m);
  if (c === null) return 0;
  return FEATURE_CLEARCOAT | (has(c.strengthTexture) ? FEATURE_CLEARCOAT_MAP : 0) | (has(c.roughnessTexture) ? FEATURE_CLEARCOAT_ROUGHNESS_MAP : 0)
    | (has(c.normalTexture) ? FEATURE_CLEARCOAT_NORMAL_MAP : 0);
}

export function hasGlass(m: MaterialDesc): m is MaterialDesc & { glass: NonNullable<MaterialDesc['glass']> } {
  return m.unlit !== true && m.glass != null && m.glass.transmission > 0;
}

function glassFeatures(m: MaterialDesc, fallback: boolean): number {
  if (!hasGlass(m)) return 0;
  const g = m.glass, hasVolume = (g.thickness ?? 0) > 0;
  const disperses = !fallback && hasVolume && Math.fround(g.dispersion ?? 0) > 0 && Math.fround(m.ior ?? 1.5) > 1;
  return FEATURE_GLASS | (has(g.transmissionTexture) ? FEATURE_TRANSMISSION_MAP : 0)
    | (hasVolume && has(g.thicknessTexture) ? FEATURE_THICKNESS_MAP : 0)
    | (disperses ? FEATURE_DISPERSION : 0)
    | (fallback ? FEATURE_GLASS_FALLBACK : 0);
}

/**
 * An animated base-colour placement (docs/architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23): MaterialDesc.animatedUv lists 'color',
 * so the base colour texture is sampled at the placement in the material's block of region 6 (material-layout.ts
 * REGION_BASE_PLACEMENT), which Material.setTextureTransform writes. Its variants draw with the base placement text of
 * their module (shaders/forward.wgsl.ts MODULE_BASE_UV); a material without it keeps its word and its pipeline.
 */
export const FEATURE_BASE_UV = 1 << 24;
/**
 * The material is drawn with fog: the scene was built with fog (SceneOptions.fog) and the material does not opt out
 * (MaterialDesc.fog false). Decided at scene build and kept in the material's half of the word, so a scene without
 * fog uses the ordinary forward variants (ARCHITECTURE §17).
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

/**
 * The second word of a material's half (see the layout above): new material features take their bits here, from bit
 * 12, and set them in this function. Every reader of the first word is handed this one with it.
 */
export function materialFeatures2(m: MaterialDesc): number {
  return declaresLobes(m) ? lobeCode.m!.features(m) : 0;
}

/** A material has a KHR lobe (FEATURE_LOBES in the second word). */
export const FEATURE_LOBES = 1;

/**
 * The lobes' code (lobes.ts LOBES): a scene build or an edit that declares a lobe loads it and sets it here before its
 * content is read, as coatCode. A lobe that reaches this file without it throws.
 */
export const lobeCode: {
  m?: typeof import('./lobes.ts').LOBES;
  wgsl?: typeof import('../../shaders/lobes.wgsl.ts').forwardLobesWgsl;
  glMaps?: typeof import('./gl/lobes.ts').glLobeMaps;
} = {};

/** Whether a material declares a lobe, on or off: its checks need the lobes' code. */
export function declaresLobes(m: MaterialDesc): boolean {
  return m != null && (m.sheen != null || m.diffuseRoughness != null || m.iridescence != null || m.anisotropy != null);
}

function featuresOfPlacement(m: MaterialDesc, p: MaterialPlacement, fog: FogSpace | null, glassFallback: boolean): number {
  return texturesOfPlacement(m, p) | (materialSpecular(m) << FEATURE_SPECULAR_SHIFT)
    | (fog !== null && m.fog !== false ? FEATURE_FOG : 0) | (fog === 'srgb' ? FEATURE_DISPLAY_COLOR : 0)
    | (m.alphaMode === 'additive' ? FEATURE_ADDITIVE : 0) | (p.base !== null ? FEATURE_BASE_UV : 0)
    | glassFeatures(m, glassFallback) | clearcoatFeatures(m) | impostorFeatures(m)
    | (m.volumeFade && m.shader === undefined && (m.alphaMode === 'blend' || m.alphaMode === 'additive') && !hasGlass(m) ? FEATURE_VOLUME_FADE : 0);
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
 * From this bit, one bit for each of the specular, glass and coat textures the layout would declare, in that order,
 * that it leaves out: a coat over glass declares only the maps it samples (coat-glass.ts coatGlassGroup).
 */
export const GROUP_ABSENT_SHIFT = 8;
/** The group of a material with a KHR lobe; the six map bits it declares are above it (lobes.ts). */
export const GROUP_LOBES = 1 << 16;

/**
 * The coat code (coat.ts COAT): a scene build or an edit that declares a `clearcoat` loads it and sets it here before
 * its content is checked (renderer.ts, gl/scene.ts, edit-checks.ts). A coat that reaches this file without it throws.
 */
export const coatCode: { m?: typeof import('./coat.ts').COAT } = {};

/** Whether a material declares a coat, drawn or not: its checks need the coat code. */
export function declaresCoat(m: MaterialDesc): boolean {
  return m?.clearcoat != null;
}

/** The coat-over-glass text of WebGPU, set by the scene build that first declares such a material. */
export const coatGlassText: { wgsl?: typeof import('./coat-glass.ts').COAT_GLASS } = {};

/**
 * The group features a hook's materials and pipelines take: GROUP_HOOK when its vertex hook reads parameters or it
 * samples textures, and its texture count. 0 for a hook that needs neither, whose groups are the engine's.
 */
export function hookGroupOf(h: Pick<MaterialHook, 'vertex' | 'params' | 'textures'>): number {
  const textures = h.textures.length;
  return (textures > 0 || (h.vertex && h.params.length > 0) ? GROUP_HOOK : 0) | (textures << GROUP_HOOK_TEXTURES_SHIFT);
}

/**
 * The group-1 features (GROUP_*) of a feature word: which textures beyond the engine's six its layout has; a coat over
 * glass's are its text's (coat-glass.ts coatGlassGroup).
 */
export function groupFeatures(word: number, word2 = 0): number {
  return (word & (FEATURE_CLEARCOAT | FEATURE_GLASS)) === (FEATURE_CLEARCOAT | FEATURE_GLASS) ? coatGlassText.wgsl!.group(word)
    : ((word & FEATURE_SPECULAR) !== 0 ? GROUP_SPECULAR : 0) | ((word & FEATURE_GLASS) !== 0 ? GROUP_GLASS : 0)
      | ((word & FEATURE_CLEARCOAT) !== 0 ? GROUP_CLEARCOAT : 0)
      | ((word2 & FEATURE_LOBES) !== 0 ? lobeCode.m!.group(word2) : 0);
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
  if (m.unlit === true) return (has(m.colorTexture) ? TEX_BASE : 0) | UNLIT;
  return (has(m.colorTexture) ? TEX_BASE : 0) | (has(m.normalTexture) ? TEX_NORMAL : 0)
    | (has(m.ormTexture) ? TEX_ORM : 0) | (has(m.emissiveTexture) ? TEX_EMISSIVE : 0)
    | (p.normal !== null ? UVX_NORMAL : 0) | (p.orm !== null ? UVX_ORM : 0) | (p.emissive !== null ? UVX_EMISSIVE : 0);
}

const has = (t: number | undefined | null): boolean => t !== undefined && t !== null;

/*
 * Material animation (docs/architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23; owner decision 23). MaterialDesc.animatedUv lists the slots
 * whose placement Material.setTextureTransform may move; it is known at scene build, where their variants compile. An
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
    case 'color': return ANIM_BASE;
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
  if (m.unlit === true) return has(m.colorTexture) ? ANIM_BASE : 0;
  const s = m.specular, glass = glassFeatures(m, false);
  return (has(m.colorTexture) ? ANIM_BASE : 0) | (has(m.normalTexture) ? ANIM_NORMAL : 0) | (has(m.ormTexture) ? ANIM_ORM : 0)
    | (has(m.emissiveTexture) ? ANIM_EMISSIVE : 0)
    | (s != null && (has(s.strengthTexture) || has(s.colorTexture)) ? ANIM_SPECULAR : 0)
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
  /** The KHR lobe textures' one placement (lobes.ts lobeUv), which their block always applies. */
  readonly lobes?: ArrayLike<number> | null;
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
 * placed at colorUv ∘ uvScaleOffset and every other slot at its own placement ∘ uvScaleOffset, each in the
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
    base: animated & ANIM_BASE ? onRaw(m.colorUv) ?? IDENTITY_UV : null,
    normal: lit ? slot(ANIM_NORMAL, m.normalUv) : null,
    orm: lit ? slot(ANIM_ORM, m.ormUv) : null,
    emissive: lit ? slot(ANIM_EMISSIVE, m.emissiveUv) : null,
    specular: sp === null ? null : (secondary & ANIM_SPECULAR ? sp.uv : onRaw(sp.uv)) ?? null,
    transmission: slot(ANIM_TRANSMISSION, m.glass?.transmissionUv),
    thickness: slot(ANIM_THICKNESS, m.glass?.thicknessUv),
    clearcoat: lit && m.clearcoat ? onRaw(m.clearcoat.uv) ?? null : null,
    ...(lit && declaresLobes(m) ? { lobes: onRaw(lobeCode.m!.uv(m)) ?? null } : {}),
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
  /** Per material: the second word of that half (materialFeatures2). */
  readonly features2Of: Uint32Array;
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
   * The scene's copy of `params` (MaterialTables.data). Material's setters and setTextureTransform write its blocks
   * and mark them (markParams); the frame's upload point (uploadMaterialParams) writes the marked blocks.
   */
  readonly data: Float32Array;
  /** The envelope of the marked blocks, floats [dirtyFirst, dirtyEnd) of `data`; empty when dirtyEnd ≤ dirtyFirst. */
  dirtyFirst: number;
  dirtyEnd: number;
  /** One byte per block of `data` (MATERIAL_FLOATS), 1 when it changed since the last upload. Made by the first mark. */
  dirtyMarks?: Uint8Array;
  /**
   * Goes up with every change that can alter a picture: a parameter write that changed a float, or blocks a scene edit
   * wrote. Whoever accumulates across frames compares it with the value it last saw.
   */
  version: number;
  /** A change moved what masked casters cover, so the frame draws the cached shadow views again and clears this. */
  shadowsStale?: boolean;
  /** Per material: ANIM_* bits of its animated slots (MaterialDesc.animatedUv). */
  readonly animatedOf: Uint8Array;
  readonly secondaryOf?: Uint8Array;
  /** Per material: the id of its hook (hooks.ts HookDef.id; MaterialDesc.hook), 0 for none; absent in sets without hooks. */
  readonly hookOf?: Uint8Array;
  /** A scene edit can reuse a material slot. Look up displacement by the stable hook id instead. */
  hookBounds?: { readonly byId: readonly number[]; readonly max: number };
  /** TAA invalidates vertex-hooked surfaces even when their culling bounds need no expansion. */
  hasVertexHooks?: boolean;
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
  readonly features2Of: Uint32Array;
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

/**
 * An impostor material (MaterialDesc.impostor): a grid of 1 to 64, both atlases, mask mode, and none of what its text
 * does not draw (a hook, a coat, glass, specular, texture placements, a second UV set, animated UVs).
 */
function validateImpostor(m: MaterialDesc, where: string): void {
  const im = m.impostor!;
  if (im === null || typeof im !== 'object') fail(`${where}: impostor must be { grid, kind? }`);
  if (!(Number.isInteger(im.grid) && im.grid >= 1 && im.grid <= 64)) fail(`${where}: impostor.grid ${String(im.grid)} is not a whole number from 1 to 64`);
  if (im.kind !== undefined && im.kind !== 'sphere' && im.kind !== 'hemisphere') fail(`${where}: impostor.kind ${String(im.kind)} is not 'sphere' or 'hemisphere'`);
  if (!has(m.colorTexture) || !has(m.ormTexture)) fail(`${where}: an impostor needs its colour atlas as colorTexture and its normal atlas (a linear RGBA texture, usage 'orm') as ormTexture`);
  if (m.alphaMode !== 'mask') fail(`${where}: an impostor draws in mask mode (its coverage against alphaCutoff), not ${String(m.alphaMode)}`);
  const not: [boolean, string][] = [
    [m.hook !== undefined, 'a hook'], [m.clearcoat !== undefined && m.clearcoat !== null, 'clearcoat'], [m.glass !== undefined && m.glass !== null, 'glass'],
    [m.specular !== undefined && m.specular !== null, 'specular'], [has(m.normalTexture) || has(m.emissiveTexture), 'normal or emissive texture'],
    [m.normalUv !== undefined || m.ormUv !== undefined || m.emissiveUv !== undefined || m.colorUv !== undefined || m.uvScaleOffset !== undefined || m.uvBaked !== undefined, 'texture placements'],
    [(m.secondaryUv?.length ?? 0) > 0, 'a second UV set'], [(m.animatedUv?.length ?? 0) > 0, 'animated UVs'],
  ];
  for (const [bad, what] of not) if (bad) fail(`${where}: an impostor takes no ${what}`);
}

// development only {
/**
 * The fields of a material and of its specular, clearcoat and glass objects: a name outside these is refused in the
 * development build, since JavaScript points at no misspelt or old field and the material would draw as if it were
 * absent. `satisfies` keeps each list equal to its type's keys. The production build has neither the lists nor the check.
 */
const MATERIAL_FIELDS = {
  name: 1, color: 1, alpha: 1, emissive: 1, roughness: 1, metallic: 1, normalScale: 1, occlusionStrength: 1, alphaMode: 1, volumeFade: 1,
  alphaCutoff: 1, doubleSided: 1, hook: 1, hookParams: 1, hookTextures: 1, shader: 1, unlit: 1, specular: 1, ior: 1, clearcoat: 1,
  impostor: 1, glass: 1, fog: 1, sheen: 1, diffuseRoughness: 1, iridescence: 1, anisotropy: 1, colorTexture: 1, normalTexture: 1, ormTexture: 1, emissiveTexture: 1, wrap: 1, sampler: 1,
  uvScaleOffset: 1, normalUv: 1, ormUv: 1, emissiveUv: 1, uvBaked: 1, secondaryUv: 1, animatedUv: 1, colorUv: 1,
} satisfies Record<keyof MaterialDesc, 1>;
const SPECULAR_FIELDS = { strength: 1, color: 1, strengthTexture: 1, colorTexture: 1, uv: 1, colorUv: 1 } satisfies Record<keyof MaterialSpecular, 1>;
const CLEARCOAT_FIELDS = {
  strength: 1, roughness: 1, strengthTexture: 1, roughnessTexture: 1, normalTexture: 1, normalScale: 1, uv: 1,
} satisfies Record<keyof MaterialClearcoat, 1>;
const GLASS_FIELDS = {
  transmission: 1, thickness: 1, refractionEdgeFade: 1, dispersion: 1, attenuationDistance: 1, attenuationColor: 1, transmissionTexture: 1,
  thicknessTexture: 1, transmissionUv: 1, thicknessUv: 1, thicknessScale: 1,
} satisfies Record<keyof MaterialGlass, 1>;
/** The names of 0.7, by what they are now. */
const RENAMED: Readonly<Record<string, string>> = {
  baseColorFactor: 'color (and alpha for its fourth number)', emissiveFactor: 'emissive', roughnessFactor: 'roughness', metallicFactor: 'metallic',
  baseColorTexture: 'colorTexture', baseColorUv: 'colorUv', factor: 'strength', colorFactor: 'color', texture: 'strengthTexture',
  transmissionFactor: 'transmission', thicknessFactor: 'thickness',
};

/** Edit distance of two names, letters compared without case. */
function distance(a: string, b: string): number {
  a = a.toLowerCase(); b = b.toLowerCase();
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** Refuses a field `object` does not have, naming the material, the field and the closest name it has. */
function checkFields(object: object, known: Readonly<Record<string, 1>>, where: string, prefix: string): void {
  for (const key of Object.keys(object)) {
    if (Object.hasOwn(known, key)) continue;
    const renamed = RENAMED[key];
    let closest = '', best = Infinity;
    for (const name of Object.keys(known)) { const d = distance(key, name); if (d < best) { best = d; closest = name; } }
    const hint = renamed !== undefined && Object.hasOwn(known, renamed.split(' ')[0]) ? `${prefix}${renamed}` : `${prefix}${closest}`;
    fail(`${where}: unknown field ${prefix}${key}; did you mean ${hint}?`);
  }
}

/** Every field of the material and of its specular, clearcoat and glass objects is one their types have. */
function checkMaterialFields(m: MaterialDesc, where: string): void {
  checkFields(m, MATERIAL_FIELDS, where, '');
  if (m.specular != null && typeof m.specular === 'object') checkFields(m.specular, SPECULAR_FIELDS, where, 'specular.');
  if (m.clearcoat != null && typeof m.clearcoat === 'object') checkFields(m.clearcoat, CLEARCOAT_FIELDS, where, 'clearcoat.');
  if (m.glass != null && typeof m.glass === 'object') checkFields(m.glass, GLASS_FIELDS, where, 'glass.');
}
// } development only

export function validateMaterial(m: ResolvedMaterial, i: number, textureCount: number): void {
  const where = `material ${i} (${m.name})`;
  // development only {
  checkMaterialFields(m, where);
  // } development only
  // resolveMaterial has turned every colour string into numbers.
  const colour = (a: ArrayLike<number> | undefined, key: string): void => {
    if (key === 'color' && a !== undefined && a.length === 4) fail(`${where}: color has four numbers; alpha is a field of its own (color: [r, g, b], alpha: a)`);
    numbers(a, 3, key);
  };
  if (typeof m.alpha !== 'number' || !(m.alpha >= 0 && m.alpha <= 1)) fail(`${where}: alpha must be a number from 0 to 1, not ${String(m.alpha)}`);
  if (m.alphaMode !== 'opaque' && m.alphaMode !== 'mask' && m.alphaMode !== 'blend' && m.alphaMode !== 'additive') {
    fail(`${where}: bad alphaMode ${String(m.alphaMode)} (opaque, mask, blend or additive)`);
  }
  if (m.unlit !== undefined && typeof m.unlit !== 'boolean') fail(`${where}: unlit must be a boolean`);
  if (m.fog !== undefined && typeof m.fog !== 'boolean') fail(`${where}: fog must be a boolean`);
  if (m.hookParams !== undefined && m.hook === undefined) fail(`${where}: hookParams needs a hook (MaterialDesc.hook) whose parameters they set`);
  if (m.impostor !== undefined) validateImpostor(m, where);
  if (m.hookTextures !== undefined && m.hook === undefined) fail(`${where}: hookTextures needs a hook (MaterialDesc.hook) whose textures they give`);
  for (const key of ['colorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture'] as const) {
    const t = m[key];
    if (t !== undefined && t !== null && !(Number.isInteger(t) && t >= 0 && t < textureCount)) fail(`${where}: ${key} ${t} out of range`);
  }
  const numbers = (a: ArrayLike<number> | undefined, n: number, key: string): void => {
    if (a === undefined) return;
    if (a.length < n) fail(`${where}: ${key} needs ${n} numbers`);
    for (let k = 0; k < n; k++) if (!Number.isFinite(a[k])) fail(`${where}: ${key} has a non-finite number`);
  };
  for (const [key, n] of [['uvScaleOffset', 4], ['normalUv', 6], ['ormUv', 6], ['emissiveUv', 6], ['uvBaked', 5], ['colorUv', 6]] as const) {
    numbers(m[key], n, key);
  }
  colour(m.color, 'color');
  colour(m.emissive, 'emissive');
  if (m.secondaryUv !== undefined) {
    if (!Array.isArray(m.secondaryUv)) fail(`${where}: secondaryUv must be an array of texture slots`);
    for (const slot of m.secondaryUv) {
      const bound = slot === 'specularColor' ? m.unlit !== true && has(m.specular?.colorTexture)
        : slot === 'specular' ? m.unlit !== true && has(m.specular?.strengthTexture)
        : (sampledSlots(m) & textureSlotBit(slot)) !== 0;
      if (!bound || String(slot) === 'color') fail(`${where}: secondaryUv names unavailable slot ${String(slot)}`);
    }
  }
  if (m.clearcoat !== undefined && m.clearcoat !== null) coatCode.m!.check(m, where, textureCount);
  if (declaresLobes(m)) lobeCode.m!.check(m, where, textureCount);
  if (m.animatedUv !== undefined) {
    if (!Array.isArray(m.animatedUv)) fail(`${where}: animatedUv must be an array of texture slots`);
    const sampled = sampledSlots(m);
    for (const slot of m.animatedUv as readonly string[]) {
      const bit = textureSlotBit(slot);
      if (bit === 0) fail(`${where}: animatedUv: unknown slot ${String(slot)} (color, normal, orm, emissive, specular, transmission or thickness)`);
      if ((sampled & bit) === 0) {
        fail(`${where}: animatedUv lists ${slot}, which has no texture the material samples${m.unlit === true ? ' (an unlit material samples base colour only)' : ''}`);
      }
    }
  }
  if (m.colorUv !== undefined && (animatedSlots(m) & ANIM_BASE) === 0) {
    fail(`${where}: colorUv is read only on a material whose base colour is animated (animatedUv lists 'color')`);
  }
  const s = m.specular;
  if (s !== undefined) {
    if (typeof s !== 'object' || s === null) fail(`${where}: specular must be an object`);
    if (s.strength !== undefined && !Number.isFinite(s.strength)) fail(`${where}: specular.strength must be a finite number`);
    colour(s.color, 'specular.color');
    numbers(s.uv, 6, 'specular.uv');
    numbers(s.colorUv, 6, 'specular.colorUv');
    for (const key of ['strengthTexture', 'colorTexture'] as const) {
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
    if (!(g.transmission >= 0 && g.transmission <= 1)) fail(`${where}: glass.transmission must be in [0, 1]`);
    if (g.thickness !== undefined && (!Number.isFinite(g.thickness) || g.thickness < 0)) {
      fail(`${where}: glass.thickness must be finite and non-negative`);
    }
    if (g.refractionEdgeFade !== undefined && (!Number.isFinite(g.refractionEdgeFade) || g.refractionEdgeFade < 0 || g.refractionEdgeFade > 0.5)) {
      fail(`${where}: glass.refractionEdgeFade must be in [0, 0.5]`);
    }
    if (g.dispersion !== undefined && (!Number.isFinite(g.dispersion) || g.dispersion < 0)) {
      fail(`${where}: glass.dispersion must be finite and non-negative`);
    }
    if (g.attenuationDistance !== undefined && !(g.attenuationDistance > 0)) fail(`${where}: glass.attenuationDistance must be positive`);
    colour(g.attenuationColor, 'glass.attenuationColor');
    const attenuation = g.attenuationColor;
    if (attenuation !== undefined) {
      for (let k = 0; k < 3; k++) if (attenuation[k] < 0 || attenuation[k] > 1) fail(`${where}: glass.attenuationColor must be in [0, 1]`);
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
  const featuresOf = new Uint32Array(n), features2Of = new Uint32Array(n);
  const placements: MaterialPlacement[] = [];
  let placed = false, specular = false, base = false, glass = false, clearcoat = false, lobes = false;
  for (let i = 0; i < n; i++) {
    validateMaterial(descs[i], i, textureCount);
    const p = materialPlacement(descs[i]);
    placements.push(p);
    featuresOf[i] = featuresOfPlacement(descs[i], p, fog, glassFallback);
    features2Of[i] = materialFeatures2(descs[i]);
    if (features2Of[i] & FEATURE_LOBES) lobes = true;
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
  const data = new Float32Array(MATERIAL_FLOATS * (lobes ? lobeCode.m!.regions : materialRegions(placed, specular, base, glass, secondaryOf !== undefined, hookParams, clearcoat)) * n);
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
    for (let k = 0; k < 3; k++) data[o + M_BASE_COLOR + k] = m.color[k];
    data[o + M_BASE_COLOR + 3] = m.alpha;
    for (let k = 0; k < 3; k++) data[o + M_EMISSIVE + k] = m.emissive[k];
    data[o + M_EMISSIVE + 3] = m.alphaMode === 'mask' ? m.alphaCutoff : 0;
    data[o + M_PBR] = m.roughness;
    data[o + M_PBR + 1] = m.metallic;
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
      const sb = (REGION_SPECULAR * n + i) * MATERIAL_FLOATS, sp: NonNullable<ResolvedMaterial['specular']> = m.specular ?? {};
      const color = sp.color ?? [1, 1, 1], ior = m.ior ?? 1.5;
      const f0 = ior === 1.5 ? DIELECTRIC_F0 : ((ior - 1) / (ior + 1)) ** 2;
      for (let k = 0; k < 3; k++) data[sb + MS_FACTOR + k] = f0 * color[k];
      data[sb + MS_FACTOR + 3] = sp.strength ?? 1;
      place(sb + MS_UV_LINEAR, sb + MS_UV_OFFSET, featuresOf[i] & FEATURE_SPECULAR ? p.specular ?? IDENTITY_UV : IDENTITY_UV);
    }
    if (featuresOf[i] & FEATURE_GLASS) {
      const g = m.glass!, block = (REGION_GLASS * n + i) * MATERIAL_FLOATS;
      data[block + MG_FACTORS] = g.transmission;
      data[block + MG_FACTORS + 1] = g.thickness ?? 0;
      data[block + MG_FACTORS + 2] = 1 / (g.attenuationDistance ?? Infinity);
      data[block + MG_FACTORS + 3] = m.ior ?? 1.5;
      // Exact glass uses emissive.w for the fade width. The blended fallback still needs its original alpha class.
      data[block + MG_ATTENUATION + 3] = glassFallback ? alphaClass(m) : g.refractionEdgeFade ?? 0;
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
    if (features2Of[i] & FEATURE_LOBES) lobeCode.m!.pack(data, n, i, m, p.lobes ?? IDENTITY_UV, place);
    if (featuresOf[i] & FEATURE_CLEARCOAT) {
      coatCode.m!.pack(data, n, i, m.clearcoat!, p.clearcoat ?? IDENTITY_UV, place);
    }
    if (base) {
      // Every material has the block when one has it; only an animated base colour's is read (FEATURE_BASE_UV).
      const c = (REGION_BASE_PLACEMENT * n + i) * MATERIAL_FLOATS;
      place(c + MP_BASE_LINEAR, c + MP_BASE_OFFSET, p.base ?? IDENTITY_UV);
    }
  }
  return {
    data, placed, specular, ...(clearcoat ? { clearcoat } : {}), base, featuresOf, features2Of, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf, names: descs.map(m => m.name), animatedOf,
    unseen, unseenIdentity, hookOf, noCastOf, ...(secondaryOf ? { secondaryOf } : {}),
    ...(hookParams ? { hookParamsOf: descs.map((m, i) => hookOf[i] === 0 ? NO_PARAMS : hooks!.get(m.hook!)!.params) } : {}),
  };
}

export function materialDisplacement(set: MaterialSet, material: number): number {
  const bounds = set.hookBounds;
  if (!bounds) return 0;
  const hook = set.hookOf?.[material];
  return hook === undefined ? bounds.max : (bounds.byId[hook] ?? bounds.max);
}

/** What the material tables need of a registered hook (hooks.ts HookDef). */
export interface MaterialHook {
  readonly id: number;
  readonly castShadows: boolean;
  readonly vertex: boolean;
  /** It declares `fn light` (hooks.ts HookDef.light), which an unlit material has no light loops for. */
  readonly light?: boolean;
  readonly adjustUv?: boolean;
  readonly params: readonly HookParam[];
  readonly textures: readonly string[];
}

const NO_PARAMS: readonly HookParam[] = [];
export const NO_HOOK_TEXTURES: readonly (number | null)[] = [];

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
  if (def.adjustUv && ((features & (UVX_ALL | FEATURE_BASE_UV)) || secondarySlots(m) || m.alphaMode === 'mask')) {
    fail(`${where}: hook '${m.hook}' uses adjustUv, which requires shared primary UVs and no alpha mask`);
  }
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
 * The allocation-free per-frame version of uv-affine.ts tangentFrame, with length computed using Math.sqrt.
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
 * Material.setTextureTransform: the texture transform of `slot` of `material` becomes T(offset) · R(rotation) · S(scale)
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
  if (bit === 0) fail(`setTextureTransform: unknown slot ${String(slot)} (color, normal, orm, emissive, specular, transmission or thickness)`);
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
export const hookIn = new Float64Array(4);

/**
 * Material.params: writes parameter `name` of material `material`'s hook into its hook block (region 8) and widens
 * the dirty range when a float changed; the frame's upload point writes it. Throws on a material out of range, a name
 * its hook does not declare or a non-finite value among the parameter's floats. Allocation-free.
 */
export function setHookParam(set: MaterialSet, material: number, name: string, x: number, y?: number, z?: number, w?: number): void {
  const a = hookIn;
  a[0] = x; a[1] = y ?? Number.NaN; a[2] = z ?? Number.NaN; a[3] = w ?? Number.NaN;
  writeHookParam(set, material, name);
}

/** setHookParam's work, on the numbers in hookIn. */
export function writeHookParam(set: MaterialSet, material: number, name: string): void {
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

/** The marks of `set`, as many as its data has blocks. Allocates on the first mark and after the set grew. */
function dirtyMarks(set: MaterialSet): Uint8Array {
  const blocks = set.data.length / MATERIAL_FLOATS;
  if (set.dirtyMarks !== undefined && set.dirtyMarks.length === blocks) return set.dirtyMarks;
  const marks = new Uint8Array(blocks);
  if (set.dirtyMarks !== undefined) marks.set(set.dirtyMarks.subarray(0, blocks));
  return set.dirtyMarks = marks;
}

/** Marks every block of `set` for upload, as a set whose parameter buffer is new needs. */
export function markAllParams(set: MaterialSet): void {
  dirtyMarks(set).fill(1);
  set.dirtyFirst = 0;
  set.dirtyEnd = set.data.length;
  set.version++;
}

/** The run of marked blocks nextDirtyRun found, as floats [first, end) of MaterialSet.data. */
export const dirtyRun = { first: 0, end: 0 };

/**
 * The next run of neighbouring marked blocks at or past float `from`: puts it in dirtyRun, unmarks it and returns
 * true. False once none is left, which empties the envelope. Allocation-free.
 */
export function nextDirtyRun(set: MaterialSet, from: number): boolean {
  if (set.dirtyEnd <= set.dirtyFirst) return false;
  const marks = set.dirtyMarks!, end = set.dirtyEnd / MATERIAL_FLOATS;
  let i = from / MATERIAL_FLOATS;
  while (i < end && marks[i] === 0) i++;
  if (i >= end) { set.dirtyFirst = 0; set.dirtyEnd = 0; return false; }
  dirtyRun.first = i * MATERIAL_FLOATS;
  while (i < end && marks[i] !== 0) marks[i++] = 0;
  dirtyRun.end = i * MATERIAL_FLOATS;
  return true;
}

/** Marks the block starting at float `block` of `set.data` as changed. */
export function markParams(set: MaterialSet, block: number): void {
  const end = block + MATERIAL_FLOATS;
  dirtyMarks(set)[block / MATERIAL_FLOATS] = 1;
  set.version++;
  if (set.dirtyEnd <= set.dirtyFirst) { set.dirtyFirst = block; set.dirtyEnd = end; return; }
  if (block < set.dirtyFirst) set.dirtyFirst = block;
  if (end > set.dirtyEnd) set.dirtyEnd = end;
}

/**
 * A material may be drawn on geometry packed for another one (a spawn or static `materials` override)
 * only when its textures expect the UVs that geometry has: the packer wrote a transform that rotates or
 * mirrors, or TEXCOORD_1, into the UVs of the parts of the material that asked for it. Untextured
 * materials fit anywhere. Fails at load, naming both.
 */
export function checkMaterialOverride(
  t: Pick<MaterialTables, 'uvBakeOf' | 'featuresOf' | 'features2Of' | 'names' | 'secondaryOf'>, own: number, material: number, where: string, geometry = 0,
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
export function overrideFits(t: Pick<MaterialTables, 'uvBakeOf' | 'featuresOf' | 'features2Of' | 'secondaryOf'>, own: number, material: number, geometry = 0): boolean {
  if (t.secondaryOf?.[material] && !(geometry & FEATURE_SECONDARY_UV)) return false;
  // An impostor material draws on an impostor quad, and an impostor quad with one: only one replaces the other.
  if (((t.featuresOf[material] ^ t.featuresOf[own]) & FEATURE_IMPOSTOR) !== 0) return false;
  const textured = (t.featuresOf[material] & TEX_ALL) !== 0 || (t.features2Of[material] & 126 /* lobe maps */) !== 0 || featureSpecular(t.featuresOf[material]) > SPECULAR_FACTORS
    || (t.featuresOf[material] & (FEATURE_TRANSMISSION_MAP | FEATURE_THICKNESS_MAP)) !== 0;
  return material === own || !textured || t.uvBakeOf[material] === t.uvBakeOf[own];
}

/**
 * The keys of material i's texture set (MaterialSet.bindGroupOf numbers the distinct full keys in material order, on
 * either backend): [the plain key, which the shadow pass's group shares, and the full key].
 */
export function materialGroupKeys(
  m: ResolvedMaterial, i: number, tables: Pick<MaterialTables, 'featuresOf' | 'features2Of' | 'alphaOf' | 'doubleSidedOf'>, sampler: SamplerState,
  hookGroup = 0, hookTextures: readonly (number | null)[] = NO_HOOK_TEXTURES,
): [string, string] {
  const { featuresOf, features2Of, alphaOf, doubleSidedOf } = tables;
  // The placement bits are part of the key: the dynamic sort key takes the pipeline's texture set from the bind group.
  // The sampler state is too: one sampler serves the material's textures, here and in the shadow pass's alpha test.
  // And GROUP_HOOK (materialHookGroup), which gives the group, the shadow pass's included, a layout of its own.
  const key = `${m.colorTexture ?? -1}|${m.normalTexture ?? -1}|${m.ormTexture ?? -1}|${m.emissiveTexture ?? -1}|${samplerKey(sampler)}|${(featuresOf[i] & FEATURE_TEXTURES) >> UVX_SHIFT}${hookGroup !== 0 ? `|hook${hookGroup}` : ''}${hookTextures.length > 0 ? `|ht${hookTextures.join(':')}` : ''}`;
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
  // as one that does not draws with its own group and pipeline. Only a word with the bit adds to the key, so the flag adds no suffix when unset. The shadow pass uses the plain group through `key`.
  const fogKey = featuresOf[i] & FEATURE_FOG ? '|fog' : '';
  // The additive bit likewise (it picks the additive module and entry point): an additive and a blended material on
  // the same textures receive distinct groups.
  const addKey = featuresOf[i] & FEATURE_ADDITIVE ? '|add' : '';
  // And the animated base placement bit (it picks the base placement text), likewise only when set.
  const baseKey = featuresOf[i] & FEATURE_BASE_UV ? '|buv' : '';
  // And the coat: its bits (which textures its variant samples) and the textures, only on a coated material's word.
  const coatKey = word & FEATURE_CLEARCOAT ? coatCode.m!.key(word, m.clearcoat!) : '';
  // And the impostor bit (it picks the impostor text): a plain material on an impostor's textures draws with its own group.
  const impostorKey = word & FEATURE_IMPOSTOR ? '|imp' : '';
  // And the hook: the sort key holds no feature index, so a hooked material whose group would match a plain one's (a
  // hook without textures or vertex parameters) needs a group of its own, or both draw in one run with one pipeline.
  const hookKey = m.hook !== undefined ? `|h:${m.hook}` : '';
  const fullKey = (spec === 0 ? key : `${key}|s${spec}|${sp.strengthTexture ?? -1}|${sp.colorTexture ?? -1}`) + fogKey + addKey + baseKey + glassKey + dispersionKey + coatKey + impostorKey + hookKey + (word & FEATURE_VOLUME_FADE ? '|vf' : '') + (features2Of[i] !== 0 ? `|w${features2Of[i]}${features2Of[i] & FEATURE_LOBES ? lobeCode.m!.key(m) : ''}` : '');
  return [key, fullKey];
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
  const names = set.names as string[];
  for (const i of indices) {
    if (!(i >= 0 && i < N && i < n)) fail(`material set: slot ${i} is outside the set (${N}) or the tables (${n})`);
    for (let k = 0; k < setRegions; k++) {
      const from = (k * n + i) * MATERIAL_FLOATS, to = (k * N + i) * MATERIAL_FLOATS;
      // A region past the tables' (no material of theirs uses it) is zero, as a build leaves it for a material that does not.
      if (k < regions) set.data.set(tables.data.subarray(from, from + MATERIAL_FLOATS), to);
      else set.data.fill(0, to, to + MATERIAL_FLOATS);
      markParams(set, to);
    }
    set.featuresOf[i] = tables.featuresOf[i];
    set.features2Of[i] = tables.features2Of[i];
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
    featuresOf: grown(tables.featuresOf, 1), features2Of: grown(tables.features2Of, 1), alphaOf: grown(tables.alphaOf, 1), doubleSidedOf: grown(tables.doubleSidedOf, 1),
    uvFold: grown(tables.uvFold, 1), uv: grown(tables.uv, 4), uvBakeOf: grown(tables.uvBakeOf, 1),
    names: [...tables.names, ...new Array<string>(capacity - n).fill('')], animatedOf: grown(tables.animatedOf, 1),
    ...(tables.secondaryOf ? { secondaryOf: grown(tables.secondaryOf, 1) } : {}),
    hookOf: grown(tables.hookOf, 1), noCastOf: grown(tables.noCastOf, 1), unseen: grown(tables.unseen, 6),
    unseenIdentity: grown(tables.unseenIdentity, 1),
    ...(tables.hookParamsOf ? { hookParamsOf: [...tables.hookParamsOf, ...new Array<readonly HookParam[]>(capacity - n).fill(NO_PARAMS)] } : {}),
  };
}

/** The least room for materials an editable scene's material set has (SceneEdits; RFC 22). */
export const EDITABLE_MATERIALS = 64;
