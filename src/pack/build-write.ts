// The last step of a build: its sections in loading order (priority or input, without the images left out), every
// section index in the TOC remapped to that order, and the pack written (writer.ts). Hands the written pack, its
// TOC and its sections to the build's finish (build.ts), which returns them with the warnings and stats.

import { PACK_VERSION } from '../asset/pack-format.ts';
import { GlbError } from './glb.ts';
import { textureEntry } from './materials.ts';
import { writePack } from './writer.ts';
import { MAX_WARNINGS } from './build-state.ts';
import type { PackBuild, PendingSection } from './build-state.ts';
import type { StoredVariants } from './build-variants.ts';
import type { PackInput } from './build.ts';

export const GENERATOR = 'Zorza.js tools/pack.ts v1';

/** The pack of a build whose variants are stored: its sections ordered, its TOC remapped, and both written. */
export function writeBuild(build: PackBuild, inputs: readonly PackInput[], stored: StoredVariants): ReturnType<typeof writePack> {
  const { options, codecs, warnings, images, pending, imageSection, models, meshes, materials, skeletons, clips, densityVolumes } = build;
  const { variantSections, dropped, shared } = stored;
  // Loading order, then section indices remapped to it.
  const order = options.order ?? 'priority';
  const small = options.smallImageBytes ?? 256 * 1024;
  const rank = (p: PendingSection): number =>
    order === 'input' ? 0 : p.group === 'geometry' ? 0 : p.group === 'volume' ? 3 : p.group === 'clip' || p.input.bytes.length <= small ? 1 : 2;
  const sorted = pending.filter((p) => !dropped.has(p.seq)).sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 2 && a.input.bytes.length !== b.input.bytes.length) return a.input.bytes.length - b.input.bytes.length;
    return a.model - b.model || a.seq - b.seq;
  });
  const finalIndex = new Int32Array(pending.length);
  sorted.forEach((p, i) => (finalIndex[p.seq] = i));
  for (const m of meshes) {
    m.vertices = finalIndex[m.vertices];
    if (m.secondaryUv !== undefined) m.secondaryUv = finalIndex[m.secondaryUv];
    if (m.placements !== undefined) m.placements = finalIndex[m.placements];
    for (const a of m.attributes ?? []) a.section = finalIndex[a.section];
    m.indices = finalIndex[m.indices];
    if (m.morph) m.morph.section = finalIndex[m.morph.section];
  }
  for (const s of skeletons) s.section = finalIndex[s.section];
  for (const c of clips) c.section = finalIndex[c.section];
  for (const v of densityVolumes) v.section = finalIndex[v.section];
  for (const m of models) {
    for (const l of m.lines ?? []) {
      l.positions = finalIndex[l.positions];
      if (l.colors >= 0) l.colors = finalIndex[l.colors];
      if (l.indices >= 0) l.indices = finalIndex[l.indices];
    }
  }
  const textures = images.images.map((img, i) => Object.assign(textureEntry(
    img,
    dropped.has(imageSection[i]) ? -1 : finalIndex[imageSection[i]],
    (variantSections[i] ?? []).map((v) => ({ format: v.format, section: finalIndex[v.seq], width: v.width, height: v.height, levels: v.levels })),
  ), shared.has(i) ? { library: true as const } : null));
  const unlisted = build.unlisted;
  if (unlisted > 0) warnings.push(`${unlisted} more warnings are not listed; the first ${MAX_WARNINGS} are`);
  const written = writtenFor(inputs, () => writePack(sorted.map((p) => p.input), {
    format: 'zorza-pack',
    version: PACK_VERSION,
    generator: GENERATOR,
    models,
    meshes,
    materials,
    textures,
    skeletons,
    clips,
    ...(densityVolumes.length === 0 ? {} : { volumes: densityVolumes }),
    nodes: [],
    lights: [],
    probes: [],
    // Only a pack that leaves something in the library names it, so that every other pack keeps its bytes.
    ...(shared.size === 0 ? {} : { library: { name: options.library!.name } }),
  }, codecs, { compressToc: options.compressToc }));
  return written;
}

/**
 * Runs the writer, whose TOC check refuses a pack the reader would refuse: what gets there is an input the packer let
 * through, so the refusal names the input files as every other refusal of buildPack names its file.
 */
function writtenFor(inputs: readonly PackInput[], write: () => ReturnType<typeof writePack>): ReturnType<typeof writePack> {
  try {
    return write();
  } catch (e) {
    if (e instanceof GlbError) throw e;
    throw new GlbError(`${inputs.map((input) => input.file).join(', ')}: the pack fails its own check (${e instanceof Error ? e.message : String(e)})`);
  }
}
