// A separate occlusion map in a pack (TocMaterial.occlusion not packed into the metallic-roughness image): the renderer
// field it becomes (MaterialDesc.occlusion) and its placement. pack-toc-authored.ts brings it, for a TOC that has one.
import type { MaterialDesc, SecondaryUvSlot, TextureDesc } from '../scene-contract/content-types.ts';
import type { TocMaterial, TocTextureRef } from './pack-toc.ts';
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

/**
 * The occlusion fields of a lit material with a separate map. A glass material takes none, nor does one whose map
 * asks for a UV set the pack does not hold: each is drawn without occlusion, with a warning.
 */
export function occlusionFields(
  m: TocMaterial, uv: UvPlacement, warn: (message: string) => void,
  textureIndex: (ref: TocTextureRef, usage: NonNullable<TextureDesc['usage']>) => number,
  { affine: uvAffine, affineOfTransform, samplerState, isDefaultSampler }: PlacementTools,
): Partial<MaterialDesc> {
  if (!separateOcclusion(m)) return {};
  const ref = m.occlusion!, none = { occlusionStrength: 0 };
  if (m.glass !== undefined && m.glass.transmissionFactor > 0) {
    warn('a separate occlusion texture is not drawn on a transmissive material; occlusion dropped');
    return none;
  }
  const bakedSet = m.uvBake?.texCoord ?? 0, second = ref.texCoord !== bakedSet;
  if (second && m.secondaryUv !== true) {
    warn(`occlusionTexture uses TEXCOORD_${ref.texCoord}, which this pack does not hold (pack it again); occlusion dropped`);
    return none;
  }
  let place = affineOfTransform(ref.transform);
  if (!second) {
    // The stored uv0 as the shaders see it: what the packer baked, then what is folded into the instance records.
    const [a, b, c, d] = m.uvBake?.matrix ?? [1, 0, 0, 1];
    const fold = uv.fold ?? [1, 1, 0, 0];
    const seen = uvAffine.compose(uvAffine.create(), [fold[0], 0, 0, fold[1], fold[2], fold[3]], [a, b, c, d, 0, 0]);
    const back = uvAffine.invert(uvAffine.create(), seen);
    if (back === null) warn('occlusionTexture cannot be placed: the other textures collapse the UVs; sampled like them');
    else place = uvAffine.compose(uvAffine.create(), place, back);
  }
  const sampler = samplerState(ref.sampler);
  // The secondary slots the reader gives a material, with the occlusion's added.
  const secondary = second
    ? [...uv.secondary.filter(s => s !== 'clearcoat' && s !== 'clearcoatRoughness' && s !== 'clearcoatNormal') as SecondaryUvSlot[], 'occlusion' as const]
    : null;
  return {
    occlusion: {
      texture: textureIndex(ref, 'orm'),
      ...(uvAffine.isIdentity(place, 1e-7) ? {} : { uv: place }),
      ...(isDefaultSampler(sampler) ? {} : { sampler }),
    },
    ...(secondary === null ? {} : { secondaryUv: secondary }),
  };
}
