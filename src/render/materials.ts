// Material system: uploads TextureDescs, writes one parameter block per
// material into a storage array, and creates one group-1 bind group per
// distinct texture set and sampler state (one sampler per state, kept by the
// engine). A material resolves to (bind group, parameter slot, pipeline
// variant); instances carry the slot, draws carry the bind group.

import { fail } from '../core/assert.ts';
import { compose as composeUv, isIdentity as isIdentityUv } from '../core/math/uv-affine.ts';
import type { MaterialClearcoat, MaterialDesc, MaterialSampler, TextureSlot } from '../scene-contract/content-types.ts';
import { FEATURE_SECONDARY_UV } from '../scene-contract/geometry-features.ts';
import { resolveMaterial, type ResolvedContent, type ResolvedMaterial } from './content-defaults.ts';
import type { FogSpace } from './fog.ts';
import type { HookParam } from './hooks.ts';
import { MATERIAL_FLOATS, M_BASE_COLOR, M_EMISSIVE, M_PBR, UV1_SPECULAR_COLOR } from './material-layout.ts';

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
  if (!s && !hasGlass(m) && (m.ior === undefined || m.ior === 1.5) && !(materialFeatures2(m) & 1)) return 0;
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
 *   bit 0       a KHR lobe: sheen, anisotropy, iridescence or diffuse roughness                   material
 *   bits 1–6    the lobes' maps the pipeline samples (lobe-layout.ts LOBE_MAP_SHIFT)              material
 *   bit 7       the sheen roughness map is the colour map's texture                               material
 *   bit 8       the iridescence thickness map is the strength map's texture                       material
 *   bit 9       on WebGL 2 the reflection probes (gl/programs.ts GL_REFLECTIONS); no material may take it
 *   bits 10–11  reserved for the lobes
 *   bit 12      a separate occlusion map (state-layout.ts FEATURE_AO)                            material
 *   bit 13      that map samples the secondary UV stream                                        material
 *   bit 14      a height map (state-layout.ts FEATURE_BUMP)                                      material
 *   bit 15      the material states family's (state-layout.ts)
 *   bits 16–18  the scene's shaped lights (src/lights/lamp-bits.ts); no material sets them
 *   bits 19–23  the id of the render state (state-layout.ts STATE_ID)                            material
 *   bit 24      a lamp with another fall-off (lamp-bits.ts LAMP_DECAY); no material sets it
 *   bit 25      the ordered dither of a cut-out (state-layout.ts FEATURE_HASH)                    material
 *   bits 26–28  on WebGL 2 the cutoff fade, the decals and the clusters (gl/programs.ts); no material sets them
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
 * Everything of the second feature word, the optional material family (lobes.ts LOBES): null until a scene build or an
 * edit meets a material with one of its fields (declaresOptional) and loads it, before the content
 * is read. A new feature of the word goes behind these calls, not beside them.
 */
export const optional: { m?: import('./material-family.ts').MaterialFamily } = {};

/** The fields a material may declare that the material states family draws (material-states.ts). */
export const declaresStates = (m: MaterialDesc): boolean => !!(m?.occlusion || m?.bump || m?.alphaToCoverage || m?.alphaHash || (m?.depthBias ?? 0) !== 0 || (m?.depthTest ?? m?.depthWrite) !== undefined || m?.alphaMode === 'multiply' || m?.alphaMode === 'premultiplied');

/**
 * Whether a material has a field of the optional family, on or off: its checks need the family's code. A later field of
 * the family is a name here, or in declaresStates.
 */
export const declaresOptional = (m: MaterialDesc): boolean => !!(m?.sheen || m?.diffuseRoughness || m?.iridescence || m?.anisotropy) || declaresStates(m);

/**
 * The second word of a material's half (see the layout above): new material features take their bits here, from bit
 * 12, and set them in the family (lobes.ts). Every reader of the first word is handed this one with it.
 */
export function materialFeatures2(m: MaterialDesc): number {
  return optional.m?.features(m) ?? 0;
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
 * that it leaves out: glass declares only the maps it samples (coat-glass.ts coatGlassGroup).
 */
export const GROUP_ABSENT_SHIFT = 8;
/**
 * The id of a hook's texture shapes (HookDef.dims), seven bits from this one; 0 where all are 2D. Above
 * GROUP_ABSENT_SHIFT's 8 bits, so the pipeline keys that name the absent bits tell shapes apart too, and above the
 * lobes' bits (16–22) and the occlusion map's (23, state-layout.ts GROUP_AO), which a layout may hold beside them.
 */
export const GROUP_HOOK_DIMS_SHIFT = 24;

/**
 * The coat code (coat.ts COAT): a scene build or an edit that declares a `clearcoat` loads it and sets it here before
 * its content is checked (renderer.ts, gl/scene.ts, edit-checks.ts). A coat that reaches this file without it throws.
 */
export const coatCode: { m?: typeof import('./coat.ts').COAT } = {};

/** Whether a material declares a coat, drawn or not: its checks need the coat code. */
export function declaresCoat(m: MaterialDesc): boolean {
  return m?.clearcoat != null;
}

/** Which maps each glass word of WebGPU samples, with its text: set before the first glass layout (loadGlass). */
export const glassMapsText: { wgsl?: typeof import('./coat-glass.ts').COAT_GLASS } = {};

/**
 * The group features a hook's materials and pipelines take: GROUP_HOOK when its vertex hook reads parameters or it
 * samples textures, and its texture count. 0 for a hook that needs neither, whose groups are the engine's.
 */
export function hookGroupOf(h: Pick<MaterialHook, 'vertex' | 'params' | 'shared' | 'textures' | 'dims'>): number {
  const textures = h.textures.length;
  return (textures > 0 || (h.vertex && (h.params.length > 0 || h.shared !== undefined)) ? GROUP_HOOK : 0) | (textures << GROUP_HOOK_TEXTURES_SHIFT)
    // Already at its bits (GROUP_HOOK_DIMS_SHIFT); without shapes, undefined, which is 0 here.
    | h.dims!;
}

/**
 * The group-1 features (GROUP_*) of a feature word: which textures beyond the engine's six its layout has. Glass, coated
 * or not, leaves out the maps it does not sample (coat-glass.ts coatGlassGroup).
 */
export function groupFeatures(word: number, word2 = 0): number {
  return ((word & FEATURE_GLASS) !== 0 ? glassMapsText.wgsl!.group(word)
    : ((word & FEATURE_SPECULAR) !== 0 ? GROUP_SPECULAR : 0) | ((word & FEATURE_CLEARCOAT) !== 0 ? GROUP_CLEARCOAT : 0))
    // The optional family's bits, above GROUP_ABSENT_SHIFT's, so its layouts are named apart by them too.
    | (word2 && optional.m!.group(word2));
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

export const has = (t: number | undefined | null): boolean => t !== undefined && t !== null;

/*
 * Material animation (docs/architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23; owner
 * decision 23). MaterialDesc.animatedUv lists the slots whose placement Material.setTextureTransform may move; it is
 * known at scene build, where their variants compile. An animated slot is always placed in the fragment stage, from its
 * block of the parameter array (the base colour from region 6, FEATURE_BASE_UV; normal, ORM and emissive from the
 * placement regions, UVX_*; the specular textures from their block, which always places them), so moving it is a write
 * to that block and one upload, for every instance and static drawn with the material. When the animated slot is the
 * one uv0 carries (the first textured one: base colour, then normal, ORM, emissive, specular), nothing is folded into
 * the records: they carry the mesh's UVs (and an instance's own UV transform), and every textured slot of the material
 * is placed in the fragment stage relative to them, the others at their own placement composed with what would have
 * been folded.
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
  /** The one placement of the optional family's textures (lobes.ts lobeUv), which its block always applies. */
  readonly optional?: ArrayLike<number>;
  /** ANIM_* bits of the animated slots. */
  readonly animated: number;
  /** The first textured slot is animated, so nothing is folded and every slot is placed relative to the mesh's UVs. */
  readonly unfolded: boolean;
}

export function secondarySlots(m: MaterialDesc): number {
  let bits = 0;
  // 256: a slot of the material states family (its occlusion and height maps), which no ANIM_* bit names.
  if (m.secondaryUv) for (const slot of m.secondaryUv) bits |= slot === 'specularColor' ? UV1_SPECULAR_COLOR : textureSlotBit(slot) || 256;
  return bits;
}

export const IDENTITY_UV: readonly number[] = [1, 0, 0, 1, 0, 0];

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
    optional: optional.m && onRaw(optional.m.uv(m)),
    animated,
    unfolded,
  };
}

/** ALPHA_* class of a material. An additive material is blended: its feature word (FEATURE_ADDITIVE) says how. */
export function alphaClass(m: MaterialDesc, glassFallback = false): number {
  const mode = m.alphaMode ?? 'opaque';
  return mode === 'mask' ? (glassFallback && hasGlass(m) ? ALPHA_BLEND : ALPHA_MASK) : mode !== 'opaque' || (glassFallback && hasGlass(m)) ? ALPHA_BLEND : ALPHA_OPAQUE;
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
  /** Colour textures sampled by masked casters, by content index. Rebuilt when material slots change. */
  maskTextures?: ReadonlySet<number>;
  /** Per material: ANIM_* bits of its animated slots (MaterialDesc.animatedUv). */
  readonly animatedOf: Uint8Array;
  readonly secondaryOf?: Uint16Array;
  /** Per material: the id of its hook (hooks.ts HookDef.id; MaterialDesc.hook), 0 for none; absent in sets without hooks. */
  readonly hookOf?: Uint8Array;
  /** A scene edit can reuse a material slot. Look up displacement by the stable hook id instead. */
  hookBounds?: { readonly byId: readonly number[]; readonly max: number };
  /** TAA invalidates vertex-hooked surfaces even when their culling bounds need no expansion. */
  hasVertexHooks?: boolean;
  /** Per material: 1 when its hook casts no shadow (HookDesc.castShadows): its items take class 3 and stay out of the depth pass. */
  readonly noCastOf?: Uint8Array;
  /** Blend materials that write a patterned depth. The shadow views read this same table. */
  thin?: Uint8Array;
  /** Per material: its hook's parameters (hooks.ts HookParam), empty for none; present when region 8 is (material-layout.ts). */
  readonly hookParamsOf?: readonly (readonly HookParam[])[];
  /** The values the scene's hooks share, where one declares any (setHookShared). */
  readonly shared?: import('./material-options.ts').SharedValues | undefined;
  /**
   * Per animated material: 6 numbers, the inverse of the map from the stored uv0 to uv0 as the records carry it (the
   * fold after the packer's bake), which carries a slot's whole transform to its placement relative to the records.
   */
  readonly unseen: Float64Array;
  /** Per material: 1 when `unseen` is the identity (no fold and no bake), so a slot's placement is its transform as given. */
  readonly unseenIdentity: Uint8Array;
}

/** What the frame extensions of a scene (zorzajs/decals, zorzajs/reflection-probes) take of a stage's textures. */
export interface ExtensionTextures {
  /** Textures they add to a surface's stage: the most, where a kind of surface takes fewer. */
  readonly count: number;
  /** Fails, naming the material, where one of an edit's (`slots` of `tables`, the first of them material `first`) does not fit. */
  check(tables: MaterialTables, slots: readonly number[], first: number): void;
}

/** Everything of a MaterialSet that needs no GPU: the parameter data and the per-material tables. */
export interface MaterialTables {
  /**
   * Parameter blocks in regions of N, one block per material each (material-layout.ts): region 0 the parameters,
   * 1 and 2 the placements when `placed`, 3 the specular blocks when `specular`, 6 the base placements when `base`;
   * as many regions as the highest one used, those no material uses left zero.
   */
  data: Float32Array;
  /** A material places a texture on its own, so the placement regions are filled. */
  readonly placed: boolean;
  /** A material has KHR_materials_specular, so the specular region is filled. */
  readonly specular: boolean;
  /** A material has a coat (KHR_materials_clearcoat), so the coat region is filled and shadows bind plain groups. */
  clearcoat?: boolean;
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
  secondaryOf?: Uint16Array;
  readonly hookOf: Uint8Array;
  readonly noCastOf: Uint8Array;
  hookParamsOf?: readonly (readonly HookParam[])[];
  shared?: import('./material-options.ts').SharedValues;
  readonly unseen: Float64Array;
  readonly unseenIdentity: Uint8Array;
}

/**
 * The code of what a plain material does not have (material-options.ts OPTIONS), set by the scene build that needs it
 * (needsMaterialOptions) before it reads a material's tables.
 */
export const materialOptions: { m?: typeof import('./material-options.ts').OPTIONS } = {};

/**
 * The fields a plain material may have and what each holds: 0 anything (materialSamplerState checks two of them), 1 a
 * boolean, 2 a texture or none, 3 and 4 that many finite numbers, 5 an alpha, 6 an alpha mode, 7 nothing.
 */
const PLAIN: Readonly<Record<string, number>> = {
  name: 0, roughness: 0, metallic: 0, normalScale: 0, occlusionStrength: 0, alphaCutoff: 0, doubleSided: 0, volumeFade: 0, wrap: 0, sampler: 0,
  unlit: 1, fog: 1, colorTexture: 2, normalTexture: 2, ormTexture: 2, emissiveTexture: 2, color: 3, emissive: 3, uvScaleOffset: 4,
  alpha: 5, alphaMode: 6, specular: 7, glass: 7,
} satisfies Partial<Record<keyof MaterialDesc, number>>;
const ALPHA_MODES: readonly unknown[] = ['opaque', 'mask', 'blend', 'additive', 'multiply', 'premultiplied'];

/**
 * Whether the material tables need nothing of the options' code for `m`: it has only PLAIN's fields, each with a value
 * validateMaterial (material-options.ts) takes. False for anything else, a wrong value included, which that check then names.
 */
export function isPlainMaterial(m: ResolvedMaterial, textureCount: number): boolean {
  for (const key in m) {
    const v: any = m[key as keyof ResolvedMaterial], kind = PLAIN[key];
    if (kind === 0 || (v === undefined && kind > 0)) continue;
    if (kind === 3 || kind === 4) {
      if (v?.length !== kind) return false;
      for (let k = 0; k < kind; k++) if (!Number.isFinite(v[k])) return false;
    } else if (!(kind === 1 ? typeof v === 'boolean' : kind === 2 ? v === null || (Number.isInteger(v) && v >= 0 && v < textureCount)
      : kind === 5 ? v === Math.min(Math.max(v, 0), 1) : kind === 6 && ALPHA_MODES.includes(v))) return false;
  }
  return true;
}

/** Whether a scene of `content` needs the options' code: for a material that is not plain, a second UV set or a later edit. */
export function needsMaterialOptions(content: ResolvedContent, editable: boolean): boolean {
  return editable || content.meshes.some(m => m?.secondaryUv !== undefined) || !content.materials.every(m => isPlainMaterial(m, content.textures.length));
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
 * The second UV streams of a build: its meshes, each of which is then checked to have the stream its materials read;
 * true or false alone where no mesh is added (an edit).
 */
export type MeshStreams = boolean | ResolvedContent['meshes'];

/**
 * `hooks`: the scene's registered hooks by name (hooks.ts HookRegistry.byName), which MaterialDesc.hook names; null
 * where hooks are not drawn, so a material naming one is refused. `editable`: the scene takes edits, whose materials may
 * name any of its hooks, so the hook parameters' region and tables are there when one of the hooks declares any, whether
 * or not a material's does. What a plain material does not have is the options' code (materialOptions), which a scene of
 * plain materials alone has not loaded.
 */
export function buildResolvedMaterialTables(
  descs: readonly ResolvedMaterial[], textureCount: number, fog: FogSpace | null, glassFallback: boolean, secondary: MeshStreams = false,
  hooks: ReadonlyMap<string, MaterialHook> | null = null, editable = false,
): MaterialTables {
  const n = descs.length, options = materialOptions.m;
  if (n === 0) fail('scene has no materials');
  if (n > 65535) fail('too many materials');
  const featuresOf = new Uint32Array(n), features2Of = new Uint32Array(n);
  const placements: MaterialPlacement[] = [];
  // Every bit a material of the scene has.
  let all = 0;
  for (let i = 0; i < n; i++) {
    const m = descs[i];
    if (options || !isPlainMaterial(m, textureCount)) options!.validate(m, i, textureCount);
    else materialSamplerState(m, `material ${i} (${m.name})`);
    const p = placements[i] = materialPlacement(m);
    all |= featuresOf[i] = featuresOfPlacement(m, p, fog, glassFallback);
    features2Of[i] = materialFeatures2(m);
  }
  const uvFold = new Uint8Array(n), uv = new Float32Array(n * 4), alphaOf = new Uint8Array(n), doubleSidedOf = new Uint8Array(n);
  const tables: MaterialTables = {
    data: undefined!,
    placed: (all & UVX_ALL) !== 0, specular: (all & FEATURE_SPECULAR) !== 0, base: (all & FEATURE_BASE_UV) !== 0,
    featuresOf, features2Of, alphaOf, doubleSidedOf, uvFold, uv, uvBakeOf: new Uint16Array(n), names: descs.map(m => m.name), animatedOf: new Uint8Array(n),
    unseen: new Float64Array(n * 6), unseenIdentity: new Uint8Array(n), hookOf: new Uint8Array(n), noCastOf: new Uint8Array(n),
  };
  // Regions of N blocks up to the highest one a material uses; one, as it always was, when none needs more.
  const data = tables.data = new Float32Array(MATERIAL_FLOATS * n * (options ? options.open(tables, descs, all, hooks, secondary, editable) : 1));
  for (let i = 0; i < n; i++) {
    const m = descs[i], so = placements[i].fold;
    const o = i * MATERIAL_FLOATS;
    for (let k = 0; k < 3; k++) {
      data[o + M_BASE_COLOR + k] = m.color[k];
      data[o + M_EMISSIVE + k] = m.emissive[k];
    }
    data[o + M_BASE_COLOR + 3] = m.alpha;
    data[o + M_EMISSIVE + 3] = m.alphaMode === 'mask' ? m.alphaCutoff : 0;
    data[o + M_PBR] = m.roughness;
    data[o + M_PBR + 1] = m.metallic;
    data[o + M_PBR + 2] = m.normalScale;
    data[o + M_PBR + 3] = m.occlusionStrength;
    alphaOf[i] = alphaClass(m, glassFallback);
    doubleSidedOf[i] = m.doubleSided ? 1 : 0;
    uv[i * 4] = 1; uv[i * 4 + 1] = 1;
    // An identity placement is no placement: such a material's records are written exactly as without one. Nor is
    // anything folded for a material whose first textured slot is animated (materialPlacement).
    if (so !== null) {
      uvFold[i] = 1;
      for (let k = 0; k < 4; k++) uv[i * 4 + k] = so[k];
    }
  }
  options?.pack(tables, descs, placements, hooks, textureCount, glassFallback);
  return tables;
}

/** Both scene edits and video uploads need to know whether a texture changes cached shadows. */
export function maskTextures(materials: readonly (ResolvedMaterial | undefined)[], alphaOf: Uint8Array): ReadonlySet<number> | undefined {
  let indices: Set<number> | undefined;
  for (let i = 0; i < materials.length; i++) {
    if (alphaOf[i] !== ALPHA_MASK) continue;
    const index = materials[i]?.colorTexture;
    if (index !== undefined) (indices ??= new Set()).add(index);
  }
  return indices;
}

export function materialDisplacement(set: MaterialSet, material: number): number {
  const bounds = set.hookBounds;
  if (!bounds) return 0;
  const hook = set.hookOf?.[material];
  return hook === undefined ? bounds.max : (bounds.byId[hook] ?? bounds.max);
}

/** What the material tables need of a registered hook (hooks.ts HookDef). */
export interface MaterialHook {
  /** Set when it reads the scene depth (HookDef.sceneDepth): refuses a material that may not name such a hook. */
  readonly sceneDepth?: { check(where: string, m: MaterialDesc): void };
  readonly id: number;
  readonly castShadows: boolean;
  readonly shadowOpacity?: number;
  readonly vertex: boolean;
  /** It declares `fn light` (hooks.ts HookDef.light), which an unlit material has no light loops for. */
  readonly light?: boolean;
  /** Its surface function writes the ambient or reflection output (HookDef), which an unlit material has no terms for. */
  readonly ambient?: boolean;
  readonly reflection?: boolean;
  readonly screenReflection?: boolean;
  readonly adjustUv?: boolean;
  readonly params: readonly HookParam[];
  /** HookDef.shared and sharedStart. */
  readonly shared?: readonly HookParam[];
  readonly sharedStart?: Readonly<Record<string, number | ArrayLike<number>>>;
  readonly textures: readonly string[];
  readonly dims?: number;
}

export const NO_HOOK_TEXTURES: readonly (number | null)[] = [];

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

/** Each material's hook id, refused as the material set refuses them: for numbering a scene's variants before its set exists. */
export function materialHookIds(
  descs: readonly ResolvedMaterial[], hooks: ReadonlyMap<string, MaterialHook>, fog: FogSpace | null, glassFallback: boolean,
): Uint8Array {
  return Uint8Array.from(descs, (m, i) => (m.hook === undefined ? 0 : materialOptions.m!.hookId(m, i, materialFeatures(m, fog, glassFallback), hooks)));
}

/** Scratch of setTextureTransform: the call's numbers. */
const animIn = new Float64Array(5);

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

/** setTextureTransform's work, on the numbers in animIn: the checks a scene without an animated slot needs, then the options' code. */
function placeTextureTransform(set: MaterialSet, material: number, slot: TextureSlot): void {
  const n = set.count;
  if (!(Number.isInteger(material) && material >= 0 && material < n)) fail(`setTextureTransform: material ${material} out of range (the scene has ${n})`);
  const bit = textureSlotBit(slot);
  if (bit === 0) fail(`setTextureTransform: unknown slot ${String(slot)} (color, normal, orm, emissive, specular, transmission or thickness)`);
  if ((set.animatedOf[material] & bit) === 0) {
    fail(`setTextureTransform: material ${material} (${set.names[material]}) does not list ${slot} in animatedUv, so its variant does not place it`);
  }
  materialOptions.m!.place(set, material, bit, animIn);
}

/** The numbers of a hook parameter's write (material-options.ts writeHookParam; as animIn: no boxed doubles across a call). */
export const hookIn = new Float64Array(4);

/**
 * Material.params: writes parameter `name` of material `material`'s hook into its hook block (region 8) and widens
 * the dirty range when a float changed; the frame's upload point writes it. Throws on a material out of range, a name
 * its hook does not declare or a non-finite value among the parameter's floats. Allocation-free.
 */
export function setHookParam(set: MaterialSet, material: number, name: string, x: number, y?: number, z?: number, w?: number): void {
  const a = hookIn;
  a[0] = x; a[1] = y ?? Number.NaN; a[2] = z ?? Number.NaN; a[3] = w ?? Number.NaN;
  materialOptions.m!.param(set, material, name);
}

/** The marks of `set`, as many as its data has blocks. Allocates on the first mark and after the set grew. */
export function dirtyMarks(set: MaterialSet): Uint8Array {
  const blocks = set.data.length / MATERIAL_FLOATS;
  if (set.dirtyMarks !== undefined && set.dirtyMarks.length === blocks) return set.dirtyMarks;
  const marks = new Uint8Array(blocks);
  if (set.dirtyMarks !== undefined) marks.set(set.dirtyMarks.subarray(0, blocks));
  return set.dirtyMarks = marks;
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
  const textured = (t.featuresOf[material] & TEX_ALL) !== 0 || !!optional.m?.textured(t.features2Of[material]) || featureSpecular(t.featuresOf[material]) > SPECULAR_FACTORS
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
  // as one that does not draws with its own group and pipeline. Only a word with the bit adds to the key, so the flag
  // adds no suffix when unset. The shadow pass uses the plain group through `key`.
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
  const fullKey = (spec === 0 ? key : `${key}|s${spec}|${sp.strengthTexture ?? -1}|${sp.colorTexture ?? -1}`) + fogKey + addKey + baseKey + glassKey + dispersionKey + coatKey + impostorKey + hookKey + (word & FEATURE_VOLUME_FADE ? '|vf' : '') + (features2Of[i] !== 0 ? `|w${features2Of[i]}${optional.m!.key(m)}` : '');
  return [key, fullKey];
}

/** The least room for materials an editable scene's material set has (SceneEdits; RFC 22). */
export const EDITABLE_MATERIALS = 64;
