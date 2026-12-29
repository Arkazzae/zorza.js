// The part of reading a TOC that only some packs need: the fields of the optional family and of authored scenes, in a
// module loaded on first use. A module of its own because a pack whose TOC was parsed elsewhere (fetch-pack.ts) has to
// register them on this thread too.

import { tocFields } from './pack-toc-check.ts';
import type { PackToc } from './pack-toc.ts';
import { slotRegistry } from './texture-transform.ts';

/** The optional parts of the reader, one module for one dynamic import. */
export const authored = () => import('./pack-toc-authored.ts');
/** The material fields of the optional family (pack-toc-lobes.ts), set by the first TOC that has one. */
export let optionalFields: typeof import('./pack-toc-authored.ts').optionalFields | undefined;

/** Checks what `toc` holds beyond the base format and registers its material slots. */
export async function readOptionalFields(toc: PackToc): Promise<PackToc> {
  const family = toc.materials.some(m => 'sheen' in m || 'diffuseRoughness' in m || 'iridescence' in m || 'anisotropy' in m || 'bump' in m || (m.occlusion && !(m.ormPacked && (m.roughness ?? m.metallic))));
  if (family || toc.models.some(m => m.authored !== undefined || m.materialVariants !== undefined) || toc.meshes.some(m => 'placements' in m || 'positionStep' in m || m.attributes?.some(a => a.format))) {
    const more = await authored();
    more.checkAuthoredScenes(tocFields, toc);
    if (family) {
      more.addLobeSlots(slotRegistry);
      optionalFields = more.optionalFields;
    }
  }
  return toc;
}
