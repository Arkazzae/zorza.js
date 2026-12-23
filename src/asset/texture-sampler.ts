// glTF samplers: the one sampler state the renderer draws a pack material's textures with. The pack
// keeps every texture reference's sampler as the file gives it (TocTextureRef.sampler, in every pack
// since the format's first version); the renderer binds one sampler per material (group 1, binding 1,
// ARCHITECTURE §5), which the shadow pass's alpha test shares. Pure: shared by the packer, which warns
// when packing, the pack reader, which warns again at load, and the tests, so the three agree.

import type { AddressMode, FilterMode, TocMaterial, TocSampler, TocTextureRef } from './pack-format.ts';
import { slotRefs, UV_SLOTS, type UvSlot } from './texture-transform.ts';

/** A sampler state with every field given, as MaterialDesc.sampler takes it ('none': the full-size level only). */
export interface SamplerState {
  addressModeU: AddressMode;
  addressModeV: AddressMode;
  magFilter: FilterMode;
  minFilter: FilterMode;
  mipmapFilter: FilterMode | 'none';
}

/** The renderer's state of a pack sampler: glTF's NEAREST and LINEAR min filters sample the full-size level only. */
export function samplerState(s: TocSampler): SamplerState {
  return {
    addressModeU: s.addressModeU, addressModeV: s.addressModeV,
    magFilter: s.magFilter, minFilter: s.minFilter,
    mipmapFilter: s.mipmaps ? s.mipmapFilter : 'none',
  };
}

/** The engine's default: repeat, linear filters, linear between mip levels (glTF's sampler without fields). */
export function isDefaultSampler(s: SamplerState): boolean {
  return s.addressModeU === 'repeat' && s.addressModeV === 'repeat' && s.magFilter === 'linear' && s.minFilter === 'linear' && s.mipmapFilter === 'linear';
}

function sameSampler(a: SamplerState, b: SamplerState): boolean {
  return a.addressModeU === b.addressModeU && a.addressModeV === b.addressModeV && a.magFilter === b.magFilter
    && a.minFilter === b.minFilter && a.mipmapFilter === b.mipmapFilter;
}

/** In words, for warnings: "clamp-to-edge × repeat, linear magnification, nearest minification, linear mipmaps". */
export function describeSampler(s: SamplerState): string {
  const wrap = s.addressModeU === s.addressModeV ? s.addressModeU : `${s.addressModeU} × ${s.addressModeV}`;
  return `${wrap}, ${s.magFilter} magnification, ${s.minFilter} minification, ${s.mipmapFilter === 'none' ? 'no' : s.mipmapFilter} mipmaps`;
}

const UNLIT_SLOTS: readonly UvSlot[] = ['baseColor'];

const SLOT_LABEL: Record<UvSlot, string> = {
  baseColor: 'baseColorTexture', normal: 'normalTexture', orm: 'metallicRoughnessTexture', emissive: 'emissiveTexture',
  specular: 'specularTexture', specularColor: 'specularColorTexture', transmission: 'transmissionTexture', thickness: 'thicknessTexture',
  clearcoat: 'clearcoatTexture', clearcoatRoughness: 'clearcoatRoughnessTexture', clearcoatNormal: 'clearcoatNormalTexture',
  sheenColor: 'sheenColorTexture', sheenRoughness: 'sheenRoughnessTexture', diffuseRoughness: 'diffuseRoughnessTexture', iridescence: 'iridescenceTexture', iridescenceThickness: 'iridescenceThicknessTexture', anisotropy: 'anisotropyTexture',
};

export interface MaterialSamplerChoice {
  /** The state every texture of the material is sampled with; null for an untextured material. */
  state: SamplerState | null;
  /** What is not sampled as the file asks, in words; empty when everything is. */
  notes: string[];
}

/**
 * The sampler of a pack material: that of its first textured slot (base colour, then normal, ORM,
 * emissive, the KHR_materials_specular weight and colour; base colour is what the shadow pass
 * alpha-tests), with a note naming every other texture
 * whose sampler differs, which is then sampled with it. An occlusion texture bound with the
 * metallic-roughness one as the ORM slot counts as part of that slot. An unlit material
 * (KHR_materials_unlit) samples its base colour texture only, so its other slots, fallbacks for
 * viewers without the extension, neither choose the sampler nor raise a note.
 */
export function placeMaterialSampler(m: TocMaterial): MaterialSamplerChoice {
  const refs = slotRefs(m);
  const textured: [string, TocTextureRef][] = [];
  for (const s of m.unlit ? UNLIT_SLOTS : UV_SLOTS) {
    const ref = refs[s];
    if (ref) textured.push([SLOT_LABEL[s], ref]);
    if (s === 'orm' && ref && m.ormPacked && m.occlusion) textured.push(['occlusionTexture', m.occlusion]);
  }
  if (textured.length === 0) return { state: null, notes: [] };
  const [basisLabel, basisRef] = textured[0];
  const state = samplerState(basisRef.sampler);
  const notes: string[] = [];
  for (const [label, ref] of textured.slice(1)) {
    const own = samplerState(ref.sampler);
    if (sameSampler(own, state)) continue;
    notes.push(
      `${label} asks for a sampler of its own (${describeSampler(own)}) and is sampled like ${basisLabel} `
      + `(${describeSampler(state)}): one sampler serves a material's textures`,
    );
  }
  return { state, notes };
}
