// The maps of the material states family in a pack: a separate occlusion map (TocMaterial.occlusion not packed into the
// metallic-roughness image) and a height map (TocMaterial.bump): the renderer fields they become (MaterialDesc.occlusion
// and .bump) and their placements. pack-toc-authored.ts brings it, for a TOC that has one.
import type { MaterialDesc, SecondaryUvSlot, TextureDesc } from '../scene-contract/content-types.ts';
import type { PackToc, TocMaterial, TocTextureRef } from './pack-toc.ts';
import type { TocFields } from './pack-toc-check.ts';
import type { UvPlacement } from './texture-transform.ts';

// The reader hands these in. An import of them here would put uv-affine.ts within reach of this lazy module without the
// renderer's material tables, and esbuild would then give it a file of its own in every 3D start.
export interface PlacementTools {
  readonly affine: Pick<typeof import('../core/math/uv-affine.ts'), 'create' | 'compose' | 'invert' | 'isIdentity'>;
  readonly affineOfTransform: typeof import('./texture-transform.ts').affineOfTransform;
  readonly samplerState: typeof import('./texture-sampler.ts').samplerState;
  readonly isDefaultSampler: typeof import('./texture-sampler.ts').isDefaultSampler;
}

/** Whether a material's occlusion map is a binding of its own: it is in no image with its metallic-roughness. */
export const separateOcclusion = (m: TocMaterial): boolean => !!m.occlusion && !(m.ormPacked && (m.roughness ?? m.metallic));

/** The height map objects of a TOC, against its textures. */
export function checkBumpToc(fields: TocFields, toc: PackToc): void {
  const { fail, fin, obj, oneOf } = fields;
  for (const [i, m] of (toc.materials as unknown as Record<string, unknown>[]).entries()) {
    if (m.bump === undefined) continue;
    const p = `materials[${i}].bump`, bump = obj(m.bump, p);
    if (fin(bump.factor, `${p}.factor`) === 0) fail(`${p}.factor`, 'must be nonzero');
    oneOf(bump.heightSpace, `${p}.heightSpace`, ['object', 'world'] as const);
    fields.ref(obj(bump.texture, `${p}.texture`), `${p}.texture`, toc.textures.length, false);
  }
}

/**
 * The fields of a lit material that the states family draws: a separate occlusion map and a height map. A glass
 * material takes no occlusion map, and a map that asks for a UV set the pack does not hold is left out, each with a
 * warning.
 */
export function stateFields(
  m: TocMaterial, uv: UvPlacement, warn: (message: string) => void,
  textureIndex: (ref: TocTextureRef, usage: NonNullable<TextureDesc['usage']>) => number,
  { affine: uvAffine, affineOfTransform, samplerState, isDefaultSampler }: PlacementTools,
): Partial<MaterialDesc> {
  const second: SecondaryUvSlot[] = [];
  // The renderer's placement and sampler of a map; null for one that cannot be drawn.
  const placed = (ref: TocTextureRef, slot: 'occlusion' | 'bump') => {
    const other = ref.texCoord !== (m.uvBake?.texCoord ?? 0);
    if (other && m.secondaryUv !== true) {
      warn(`${slot}Texture uses TEXCOORD_${ref.texCoord}, which this pack does not hold (pack it again); ${slot} dropped`);
      return null;
    }
    let place = affineOfTransform(ref.transform);
    if (other) second.push(slot);
    else {
      // The stored uv0 as the shaders see it: what the packer baked, then what is folded into the instance records.
      const [a, b, c, d] = m.uvBake?.matrix ?? [1, 0, 0, 1];
      const fold = uv.fold ?? [1, 1, 0, 0];
      const seen = uvAffine.compose(uvAffine.create(), [fold[0], 0, 0, fold[1], fold[2], fold[3]], [a, b, c, d, 0, 0]);
      const back = uvAffine.invert(uvAffine.create(), seen);
      if (back === null) warn(`${slot}Texture cannot be placed: the other textures collapse the UVs; sampled like them`);
      else place = uvAffine.compose(uvAffine.create(), place, back);
    }
    const sampler = samplerState(ref.sampler);
    return {
      texture: textureIndex(ref, 'orm'),
      ...(uvAffine.isIdentity(place, 1e-7) ? {} : { uv: place }),
      ...(isDefaultSampler(sampler) ? {} : { sampler }),
    };
  };
  const out: { -readonly [K in keyof MaterialDesc]?: MaterialDesc[K] } = {};
  if (separateOcclusion(m)) {
    const glass = m.glass !== undefined && m.glass.transmissionFactor > 0;
    if (glass) warn('a separate occlusion texture is not drawn on a transmissive material; occlusion dropped');
    const occlusion = glass ? null : placed(m.occlusion!, 'occlusion');
    if (occlusion) out.occlusion = occlusion;
    else out.occlusionStrength = 0;
  }
  const bump = m.bump && placed(m.bump.texture, 'bump');
  if (bump) out.bump = { ...bump, factor: m.bump!.factor, ...(m.bump!.heightSpace === 'world' ? { heightSpace: 'world' } : {}) };
  // The secondary slots the reader gives a material, with these added.
  if (second.length > 0) {
    out.secondaryUv = [...uv.secondary.filter(s => s !== 'clearcoat' && s !== 'clearcoatRoughness' && s !== 'clearcoatNormal') as SecondaryUvSlot[], ...second];
  }
  return out;
}
