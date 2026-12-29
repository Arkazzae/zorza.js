// BuildOptions.library: a pack that other packs share textures with. An image of this build that the library holds in
// the same way is left out of the pack, which names the library instead; the reader takes the bytes from it
// (Pack.content's `library`). "The same way" is more than the same bytes: the library has to use the image for
// everything this pack does (a base colour that is also somebody's data texture is encoded another way), to hold the
// same block families in the same ASTC footprint, and to keep its image where this pack would.

import { textureVariantFormat, type TocTexture } from '../asset/pack-format.ts';
import { imageUses, planVariants } from './texture-variants.ts';
import type { PackBuild } from './build-state.ts';

/** The image of the library that stands in for image `i` of the build, or why none does (null: it has no such image). */
function unshared(build: PackBuild, i: number, held: TocTexture | undefined): string | null | true {
  const { options, images, givenVariants, impostorGrid } = build;
  const img = images.images[i];
  if (held === undefined) return null;
  // Why the library's copy would not be the same texture. Assigned to `reason`, the name under which the production
  // build codes a phrase (tools/error-codes.ts).
  let reason: string | null = null;
  if (impostorGrid.has(i)) reason = 'an impostor atlas is its model\'s own';
  else if ((givenVariants[i] ?? []).length > 0) reason = 'this input gives variants of its own for it';
  else if (img.usages.some((u) => !held.usages.includes(u))) reason = `the library has it as ${held.usages.join('+')} and this pack uses it as ${img.usages.join('+')}`;
  else if (held.section < 0 && options.imageFallback !== false) reason = 'the library dropped its image and this pack keeps images';
  if (reason !== null) return reason;
  // The variants a build of this pack would store, against those the library has for the same uses.
  const uses = imageUses(img.usages);
  const families = options.compress ?? [];
  const plan = planVariants(img, families.flatMap((family) => uses.map((use) => ({ family, use }))), undefined, { astcBlock: options.astcBlock });
  for (const use of uses) {
    const made = plan.made.filter((r) => r.use === use).map((r) => (r.family === 'astc' ? `astc-${plan.astcBlock!.join('x')}` : r.family));
    const kept = (held.variants ?? []).flatMap((v) => {
      const f = textureVariantFormat(v.format);
      if (f === null || !f.uses.includes(use)) return [];
      return [f.family === 'astc' ? `astc-${f.blockWidth}x${f.blockHeight}` : f.family];
    });
    if (made.sort().join() !== kept.sort().join()) reason = `the library's block variants of it (${kept.join(', ') || 'none'}) are not those this pack would make (${made.join(', ') || 'none'})`;
  }
  return reason ?? true;
}

/** The images of the build that stay in the library, by index; a warning says why another it holds is stored again. */
export function libraryImages(build: PackBuild): ReadonlySet<number> {
  const out = new Set<number>();
  const library = build.options.library;
  if (library === undefined) return out;
  const byHash = new Map(library.toc.textures.map((t) => [t.hash, t]));
  for (const [i, img] of build.images.images.entries()) {
    const why = unshared(build, i, byHash.get(img.hash));
    if (why === true) out.add(i);
    else if (why !== null) build.warn(`image '${img.name}' is in the library '${library.name}', but ${why}; stored in this pack`);
  }
  return out;
}
