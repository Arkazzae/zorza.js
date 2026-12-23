// KHR_texture_transform: its matrix, and the decision of where each transform of a material is
// applied (ARCHITECTURE.md §7, §8). Pure: shared by the packer, the pack reader and tests, so the
// three agree.
//
// A material's textures are placed in three steps, and only the last one costs anything per frame:
//   1. bake      the packer rewrites the UVs of the parts drawn with the material when the placement
//                rotates (a scale and an offset cannot express that), mirrors a normal-mapped
//                material (the tangents the packer generates must mirror too) or uses TEXCOORD_1;
//   2. fold      a scale and an offset go into the uv0 constants of the instance record, which the
//                vertex shader already applies to dequantise uv0;
//   3. residual  a texture placed differently from the material's first one gets its own 2×3
//                transform in the fragment shader, in a pipeline variant compiled for such materials.
// uv0 as the shaders see it is the placement of the material's first textured slot (base colour,
// then normal, ORM, emissive, the specular weight and colour): shadow depth samples base colour
// alpha with it, so a transformed alpha-tested texture casts the shadow it shows without a shader
// of its own. A slot whose transform a clip moves (KHR_animation_pointer; `animated` below,
// docs/architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23) is never baked; when it is the first textured slot nothing is
// folded either, and every slot is placed in the fragment stage from the stored UVs.

import * as uvAffine from '../core/math/uv-affine.ts';
import type { UvAffine } from '../core/math/uv-affine.ts';
import type { TocMaterial, TocTextureRef, TocTextureTransform } from './pack-format.ts';

/**
 * The extension's matrix T(offset) · R(rotation) · S(scale), with the rotation its example, the
 * Khronos TextureTransformTest model and three.js agree on:
 *   u' = sx·cos·u + sy·sin·v + ox,  v' = −sx·sin·u + sy·cos·v + oy.
 * It turns the UV coordinates counter-clockwise on the image, whose origin is the top left corner
 * and whose V axis points down, so the image appears turned clockwise. (The GLSL in the extension
 * text, read column by column as GLSL does, has the opposite sign on the sines and contradicts the
 * extension's own example, which this matrix reproduces: test/asset/texture-transform.test.ts.)
 * The pivot is the UV origin; a rotation about another point is expressed through the offset.
 */
export function affineOfTransform(t: TocTextureTransform | null): UvAffine {
  if (!t) return uvAffine.create();
  const sx = t.scale[0], sy = t.scale[1];
  // No rotation is the common case; keeping it out of sin and cos leaves the zeros exact.
  if (t.rotation === 0) return [sx, 0, 0, sy, t.offset[0], t.offset[1]];
  const c = Math.cos(t.rotation), s = Math.sin(t.rotation);
  return [sx * c, sy * s, -sx * s, sy * c, t.offset[0], t.offset[1]];
}

/**
 * The texture slots of a pack material, in the order the first textured one is chosen in; the two specular ones are
 * KHR_materials_specular's, the three clearcoat ones KHR_materials_clearcoat's. Clearcoat slots have the lowest priority.
 */
export type UvSlot =
  | 'baseColor' | 'normal' | 'orm' | 'emissive' | 'specular' | 'specularColor' | 'transmission' | 'thickness'
  | 'clearcoat' | 'clearcoatRoughness' | 'clearcoatNormal' | 'sheenColor' | 'sheenRoughness' | 'diffuseRoughness' | 'iridescence' | 'iridescenceThickness' | 'anisotropy';
export const UV_SLOTS: readonly UvSlot[] = [
  'baseColor', 'normal', 'orm', 'emissive', 'specular', 'specularColor', 'transmission', 'thickness',
  'clearcoat', 'clearcoatRoughness', 'clearcoatNormal', 'sheenColor', 'sheenRoughness', 'diffuseRoughness', 'iridescence', 'iridescenceThickness', 'anisotropy',
];

/** Each slot that holds a tangent-space normal map: the material's own and its coat's. */
export const NORMAL_SLOTS = ['normal', 'clearcoatNormal'] as const satisfies readonly UvSlot[];
export type NormalSlot = (typeof NORMAL_SLOTS)[number];

/**
 * Whether the material reads its mesh's tangent frame: a normal map, its own or its coat's, or anisotropy. Such a
 * material needs tangents split at mirrored UV seams and keeps a mirrored placement out of the stored UVs.
 */
export function hasNormalMap(m: TocMaterial): boolean {
  return m.normalTexture !== null || (m.clearcoat?.normalTexture ?? null) !== null || m.anisotropy !== undefined;
}

/** The texture of each renderer slot. The ORM slot is the metallic-roughness image (an occlusion-only image is not bound). */
export function slotRefs(m: TocMaterial): Record<UvSlot, TocTextureRef | null> {
  return {
    baseColor: m.baseColorTexture, normal: m.normalTexture, orm: m.roughness ?? m.metallic, emissive: m.emissiveTexture,
    specular: m.specular?.texture ?? null, specularColor: m.specular?.colorTexture ?? null,
    transmission: m.glass?.transmissionTexture ?? null, thickness: m.glass?.thicknessTexture ?? null,
    clearcoat: m.clearcoat?.texture ?? null, clearcoatRoughness: m.clearcoat?.roughnessTexture ?? null,
    clearcoatNormal: m.clearcoat?.normalTexture ?? null,
    sheenColor: m.sheen?.colorTexture ?? null, sheenRoughness: m.sheen?.roughnessTexture ?? null,
    diffuseRoughness: m.diffuseRoughness?.texture ?? null,
    iridescence: m.iridescence?.texture ?? null,
    iridescenceThickness: m.iridescence?.thicknessTexture ?? null,
    anisotropy: m.anisotropy?.texture ?? null,
  };
}

/** A placement record of every slot, each null. */
function noSlots<T>(): Record<UvSlot, T | null> {
  return {
    baseColor: null, normal: null, orm: null, emissive: null, specular: null, specularColor: null, transmission: null, thickness: null,
    clearcoat: null, clearcoatRoughness: null, clearcoatNormal: null, sheenColor: null, sheenRoughness: null, diffuseRoughness: null, iridescence: null, iridescenceThickness: null, anisotropy: null,
  };
}

/** The slot whose placement uv0 carries: the first textured one. */
export function basisSlot(m: TocMaterial): UvSlot | null {
  const refs = slotRefs(m);
  for (const s of UV_SLOTS) if (refs[s]) return s;
  return null;
}

/** Whether slot `s` is in `animated`; the two specular textures share one placement, so either counts for both. */
export function isAnimatedSlot(animated: ReadonlySet<UvSlot> | null, s: UvSlot): boolean {
  if (animated === null) return false;
  return animated.has(s) || (s === 'specular' && animated.has('specularColor')) || (s === 'specularColor' && animated.has('specular'));
}

/** What the packer writes into the UVs of the parts drawn with a material (TocMaterial.uvBake). */
export interface UvBake {
  /** TEXCOORD set copied into uv0. */
  texCoord: number;
  /** Linear part applied to it: [a, b, c, d], u' = a·u + b·v, v' = c·u + d·v. */
  matrix: [number, number, number, number];
}

/**
 * What the packer has to bake for a material, or null when its uv0 stays as it is. A placement that
 * rotates, or one that mirrors on a material with a normal map (tangents the packer generates must
 * turn with the UVs), is baked with its scale divided out (the larger of |sx|, |sy| becomes 1), so the baked UVs
 * span about what the source UVs did and the mesh's shared 16-bit uv0 range is not stretched by a
 * tiling factor; the scale and the offset are folded at load like any other. A mirror without a
 * normal map is a negative scale and is folded as it is: baking it would move the mirrored parts'
 * UVs to the other side of 0 and widen the range every part of the mesh shares.
 */
export function bakeFor(m: TocMaterial, animated: ReadonlySet<UvSlot> | null = null): UvBake | null {
  const slot = basisSlot(m);
  if (!slot) return null;
  const ref = slotRefs(m)[slot] as TocTextureRef;
  // A transform a clip moves is never written into the UVs: only the set is copied.
  if (isAnimatedSlot(animated, slot)) return ref.texCoord === 0 ? null : { texCoord: ref.texCoord, matrix: [1, 0, 0, 1] };
  const a = affineOfTransform(ref.transform);
  const diagonal = a[1] === 0 && a[2] === 0;
  const foldable = diagonal && ((a[0] > 0 && a[3] > 0) || !hasNormalMap(m));
  // A zero scale shows one texel row or column whatever the rotation: nothing to bake, the fold collapses the UVs.
  if (foldable || uvAffine.determinant(a) === 0) return ref.texCoord === 0 ? null : { texCoord: ref.texCoord, matrix: [1, 0, 0, 1] };
  const t = ref.transform as TocTextureTransform;
  const k = Math.max(Math.abs(t.scale[0]), Math.abs(t.scale[1]));
  return { texCoord: ref.texCoord, matrix: [a[0] / k, a[1] / k, a[2] / k, a[3] / k] };
}

export interface UvPlacement {
  /** uv0 scale and offset to fold into the instance record, [su, sv, ou, ov]; null when it is the identity. */
  fold: [number, number, number, number] | null;
  /** Slots that sample the alternate raw stream. Their residuals apply directly to its coordinates. */
  secondary: Exclude<UvSlot, 'baseColor'>[];
  /** Per slot, the transform the shader applies to its input coordinates; null when already in place. */
  residual: Record<UvSlot, UvAffine | null>;
  /**
   * Per textured slot, the map from the stored uv0 to the UV its texture is sampled with: what the
   * quantisation error of uv0 goes through before it reaches the texture.
   */
  total: Record<UvSlot, UvAffine | null>;
  /** What is not shown as the file asks, in words; empty when everything is. */
  notes: string[];
}

const SLOT_LABEL: Record<UvSlot, string> = {
  baseColor: 'baseColorTexture', normal: 'normalTexture', orm: 'metallicRoughnessTexture', emissive: 'emissiveTexture',
  specular: 'specularTexture', specularColor: 'specularColorTexture', transmission: 'transmissionTexture', thickness: 'thicknessTexture',
  clearcoat: 'clearcoatTexture', clearcoatRoughness: 'clearcoatRoughnessTexture', clearcoatNormal: 'clearcoatNormalTexture',
  sheenColor: 'sheenColorTexture', sheenRoughness: 'sheenRoughnessTexture', diffuseRoughness: 'diffuseRoughnessTexture', iridescence: 'iridescenceTexture', iridescenceThickness: 'iridescenceThicknessTexture', anisotropy: 'anisotropyTexture',
};

/** A linear part counts as a scale when its off-diagonal terms are rounding noise next to the diagonal. */
const DIAGONAL_EPS = 1e-9;
/** A map this close to the identity is one transform composed with its own inverse through rounding. */
const IDENTITY_EPS = 1e-7;

/**
 * How the renderer must place a pack material's textures, given what the packer baked
 * (TocMaterial.uvBake; absent in packs written before the packer baked anything, for which the
 * notes say what is not shown as the file asks). `animated`: the slots a clip moves; when the first
 * textured slot is one, nothing is folded and every slot's residual is its whole transform from the
 * stored uv0 (the base colour's too: MaterialDesc.baseColorUv).
 */
export function placeMaterialUv(m: TocMaterial, animated: ReadonlySet<UvSlot> | null = null): UvPlacement {
  const refs = slotRefs(m);
  const out: UvPlacement = {
    fold: null,
    secondary: [],
    residual: noSlots<UvAffine>(),
    total: noSlots<UvAffine>(),
    notes: [],
  };
  const basis = basisSlot(m);
  if (!basis) return out;
  const bakedSet = m.uvBake ? m.uvBake.texCoord : 0;
  const baked: UvAffine = m.uvBake ? [m.uvBake.matrix[0], m.uvBake.matrix[1], m.uvBake.matrix[2], m.uvBake.matrix[3], 0, 0] : uvAffine.create();
  const unbake = uvAffine.invert(uvAffine.create(), baked);
  if (!unbake) {
    out.notes.push('the UV transform recorded as baked collapses the UVs; textures are sampled with the stored uv0');
    for (const s of UV_SLOTS) if (refs[s]) out.total[s] = uvAffine.create();
    return out;
  }
  const checkSet = (s: UvSlot, ref: TocTextureRef): void => {
    if (ref.texCoord === bakedSet) return;
    out.notes.push(
      s === basis
        ? `${SLOT_LABEL[s]} uses TEXCOORD_${ref.texCoord}, which this pack does not hold in uv0 (pack it again); sampled with TEXCOORD_${bakedSet}`
        : `${SLOT_LABEL[s]} uses TEXCOORD_${ref.texCoord} but ${SLOT_LABEL[basis]} uses TEXCOORD_${bakedSet}, and a material's textures share one UV set; sampled with TEXCOORD_${bakedSet}`,
    );
  };

  const placeSecondary = (s: UvSlot, ref: TocTextureRef): boolean => {
    if (m.secondaryUv !== true || s === 'baseColor' || ref.texCoord === bakedSet) return false;
    out.secondary.push(s);
    const wanted = affineOfTransform(ref.transform);
    out.total[s] = wanted;
    if (!uvAffine.isIdentity(wanted, 0)) out.residual[s] = wanted;
    return true;
  };

  // The basis: whatever of its transform is not in the UVs must be a scale and an offset.
  const basisRef = refs[basis] as TocTextureRef;
  checkSet(basis, basisRef);
  if (isAnimatedSlot(animated, basis)) {
    // Animated: nothing folded, every slot placed from the stored uv0 (which only a set copy may have touched).
    const bakedIdentity = baked[0] === 1 && baked[1] === 0 && baked[2] === 0 && baked[3] === 1;
    for (const s of UV_SLOTS) {
      const ref = refs[s];
      if (!ref || placeSecondary(s, ref)) continue;
      if (s !== basis) checkSet(s, ref);
      const wantedSlot = affineOfTransform(ref.transform);
      const residual = bakedIdentity ? wantedSlot : uvAffine.compose(uvAffine.create(), wantedSlot, unbake);
      const placed = !uvAffine.isIdentity(residual, bakedIdentity ? 0 : IDENTITY_EPS);
      if (placed) out.residual[s] = residual;
      out.total[s] = placed ? residual : uvAffine.create();
    }
    return out;
  }
  const wanted = affineOfTransform(basisRef.transform);
  // Without a bake the wanted transform is used as it is, so its numbers reach the record exactly.
  const rest = m.uvBake ? uvAffine.compose(uvAffine.create(), wanted, unbake) : wanted;
  const scaleOnly = Math.abs(rest[1]) + Math.abs(rest[2]) <= DIAGONAL_EPS * (Math.abs(rest[0]) + Math.abs(rest[3]));
  // uv0 as the shaders see it, as a map of the stored uv0.
  const seen = uvAffine.create();
  if (!scaleOnly) {
    out.notes.push(
      uvAffine.determinant(wanted) === 0
        ? `${SLOT_LABEL[basis]} has a texture transform with a rotation and a zero scale, which is not supported; shown without it`
        : `${SLOT_LABEL[basis]} has a texture transform that rotates and was not applied when this pack was written (pack it again); shown without it`,
    );
  } else {
    // A mirror is a negative scale, folded like any other, except on a normal-mapped material, whose
    // tangents must mirror too: the packer bakes that one, so here it comes from an older pack.
    if ((rest[0] < 0 || rest[3] < 0) && (refs.normal || refs.clearcoatNormal)) {
      out.notes.push(`${SLOT_LABEL[basis]} has a texture transform that mirrors and was not applied when this pack was written (pack it again); the normal map is lit as if unmirrored`);
    }
    uvAffine.set(seen, rest[0], 0, 0, rest[3], rest[4], rest[5]);
    if (uvAffine.isIdentity(seen, m.uvBake ? IDENTITY_EPS : 0)) uvAffine.set(seen, 1, 0, 0, 1, 0, 0);
    else out.fold = [seen[0], seen[3], seen[4], seen[5]];
  }
  out.total[basis] = seen;

  // The other slots, relative to what uv0 holds: residual ∘ seen ∘ baked = the slot's own transform.
  const unseen = uvAffine.invert(uvAffine.create(), uvAffine.compose(uvAffine.create(), seen, baked));
  const sameAsBasis = (ref: TocTextureRef): boolean => scaleOnly && JSON.stringify(ref.transform) === JSON.stringify(basisRef.transform);
  for (const s of UV_SLOTS) {
    const ref = refs[s];
    if (!ref || s === basis || placeSecondary(s, ref)) continue;
    checkSet(s, ref);
    out.total[s] = seen;
    if (sameAsBasis(ref)) continue;
    if (!unseen) {
      out.notes.push(`${SLOT_LABEL[s]} cannot be placed: ${SLOT_LABEL[basis]} has a zero scale, which leaves no UVs to place it from; sampled like ${SLOT_LABEL[basis]}`);
      continue;
    }
    const residual = uvAffine.compose(uvAffine.create(), affineOfTransform(ref.transform), unseen);
    if (uvAffine.isIdentity(residual, IDENTITY_EPS)) continue;
    out.residual[s] = residual;
    out.total[s] = uvAffine.compose(uvAffine.create(), residual, seen);
  }
  return out;
}

/**
 * Whether the fragment shader turns the vertex tangent frame for a normal map of the material (its own, or its
 * coat's with `slot` 'clearcoatNormal'): its own placement (a residual) rotates or mirrors it against uv0. The turn
 * is what the normal map's UVs ask of tangents generated from uv0; tangents that came with the file are turned with
 * them too.
 */
export function normalFrameTurns(p: UvPlacement, slot: NormalSlot = 'normal'): boolean {
  const total = p.total[slot];
  if (!p.residual[slot] || !total || p.secondary.includes(slot)) return false;
  const f = uvAffine.tangentFrame([0, 0, 0], total);
  return !(f[0] === 1 && f[1] === 0 && f[2] === 1);
}
