// The block-compressed variants of a build's images, once every input has added its usages to the images it shares:
// planVariantsOf checks the variants given pre-encoded and plans and charges those BuildOptions.compress makes (the
// textures the encode jobs come from); storeVariants, once their blocks are encoded, stores each image's variants as
// sections and warns. Hands on the variant sections, the image sections left out and the variants' stats.

import type { TocTextureVariant } from '../asset/pack-format.ts';
import { BLOCK_FAMILIES, BLOCK_FORMAT_INFO, formatsServing, type BlockFamily, type BlockUse } from '../asset/texture-variant-formats.ts';
import { GlbError, chargeSteps } from './glb.ts';
import { chargeDecode, chargeVariants } from './budget.ts';
import type { Ktx2Texture } from './ktx2.ts';
import {
  checkAstcBlocks, checkAstcNormal, imageUses, planVariants, TEXTURE_COMPRESSION_NAMES, variantName, variantsOf,
  type MipChainBuilder, type TextureCompressionName, type VariantPlan,
} from './texture-variants.ts';
import { impostorMipChain } from './impostor.ts';
import { inImage } from './build-state.ts';
import { libraryImages } from './library.ts';
import type { PackBuild } from './build-state.ts';
import type { EncodedTexture, PreparedTexture, TextureVariantStats } from './build.ts';

/** An image of the pack, in order, as the last part of a build sees it: its deferred warnings and its variant slots. */
interface ImageStep {
  readonly image: number;
  /** Warnings about its given variants, emitted in the last part, where the original order of every warning holds. */
  readonly warnings: string[];
  /** Index into PreparedPack.textures, or -1 when it has no slot to fill. */
  readonly texture: number;
  readonly slots: readonly { family: BlockFamily; use: BlockUse }[];
  readonly given: readonly (Ktx2Texture & { where: string; file: string })[];
}

/** The variants of a build as planned: every image's step, and the textures whose variants the packer makes. */
export interface PlannedVariants {
  readonly families: readonly TextureCompressionName[];
  readonly leaveOut: boolean;
  readonly steps: readonly ImageStep[];
  readonly textures: readonly PreparedTexture[];
  /** Images left in the library (BuildOptions.library), by index: no variants and no image section here. */
  readonly shared: ReadonlySet<number>;
}

/** The variants as stored: their sections per image, the image sections left out, and their stats. */
export interface StoredVariants {
  readonly variantSections: { format: TocTextureVariant['format']; seq: number; width: number; height: number; levels: { offset: number; length: number }[] }[][];
  readonly dropped: ReadonlySet<number>;
  /** PlannedVariants.shared. */
  readonly shared: ReadonlySet<number>;
  readonly textureVariants: TextureVariantStats[];
}

/** The alpha an impostor is drawn alpha-tested at: its colour atlas's mips keep the coverage at it. */
const IMPOSTOR_CUTOFF = 0.5;

/** The variant given pre-encoded for `use` in `family`, if any. */
function givenFor<T extends { format: TocTextureVariant['format'] }>(given: readonly T[], family: BlockFamily, use: string): T | undefined {
  return given.find((v) => BLOCK_FORMAT_INFO[v.format].family === family && (BLOCK_FORMAT_INFO[v.format].uses as readonly string[]).includes(use));
}

/**
 * The given variants checked, image by image, and the variants the packer makes planned and charged to the files
 * whose images they are.
 */
export function planVariantsOf(build: PackBuild): PlannedVariants {
  const { options, codecs, images, materials, imageModel, givenVariants, impostorGrid, modelFiles } = build;
  // Block-compressed variants, once every input has added its usages to the images it shares: those given
  // pre-encoded, and those BuildOptions.compress makes for the formats still wanting. Each goes with the model that
  // first used its image and loads among the images. An image whose every use got a variant is left out when asked
  // (its section is dropped before the sections are ordered). The first part checks the given variants and plans and
  // charges those it makes; the last part, once their blocks are encoded, stores them and warns, image by image, in
  // the order the packer always has.
  const families = options.compress ?? [];
  const leaveOut = options.imageFallback === false;
  // The families the pack holds variants in: those asked for and those given. When images are to be left out, every
  // image should have a variant for each use in each of them, so a device that samples any family of the pack loads it.
  const givenFamilies = new Set(givenVariants.flat().map((v) => BLOCK_FORMAT_INFO[v.format].family));
  const packFamilies = BLOCK_FAMILIES.filter((f) => (families as readonly string[]).includes(f) || givenFamilies.has(f));
  const a = (format: string): string => `${/^[ae]/.test(format) ? 'an' : 'a'} ${format}`;
  // Images whose alpha a material draws: the base colour of a MASK or BLEND material (its alphaMode), and a specular
  // texture, whose weight is in its alpha. ETC2 RGB8 has no alpha (a device reads 1), so none of these takes it.
  const alphaDrawn = new Map<number, 'MASK' | 'BLEND' | 'specular'>();
  for (const m of materials) {
    if (m.alphaMode !== 'opaque' && m.baseColorTexture !== null && !alphaDrawn.has(m.baseColorTexture.texture)) {
      alphaDrawn.set(m.baseColorTexture.texture, m.alphaMode === 'mask' ? 'MASK' : 'BLEND');
    }
    if (m.specular?.texture && !alphaDrawn.has(m.specular.texture.texture)) alphaDrawn.set(m.specular.texture.texture, 'specular');
  }
  const steps: ImageStep[] = [];
  const toEncode: PreparedTexture[] = [];
  const shared = libraryImages(build);
  if (families.length > 0 || givenVariants.length > 0) {
    for (let i = 0; i < images.images.length; i++) {
      if (shared.has(i)) continue;
      const img = images.images[i], given = givenVariants[i] ?? [];
      const uses = imageUses(img.usages);
      const later = { warnings: [] as string[] };
      for (let g = 0; g < given.length; g++) {
        const v = given[g], f = BLOCK_FORMAT_INFO[v.format];
        const drawn = alphaDrawn.get(i);
        if (drawn !== undefined && (v.format === 'etc2-rgb8unorm' || v.format === 'etc2-rgb8unorm-srgb')) {
          if (drawn === 'specular') {
            throw new GlbError(`${v.where}: image '${img.name}' is a specular texture, whose weight is in its alpha, and ${v.format} has no alpha; give ${v.format.replace('rgb8', 'rgba8')}, which carries it`);
          }
          throw new GlbError(`${v.where}: image '${img.name}' is the base colour of a material with alphaMode ${drawn}, and ${v.format} has no alpha, so a device that loads it would lose the cut-outs or the transparency; give ${v.format.replace('rgb8', 'rgba8')}, which carries it`);
        }
        // A variant serves a use of its image; within a family, one variant serves each use (validatePackToc).
        const serves = f.uses.filter((u) => uses.includes(u));
        if (serves.length === 0) {
          const takes = [...new Set(uses.flatMap((u) => formatsServing(f.family, u)))];
          throw new GlbError(`${v.where}: ${a(v.format)} variant does not serve image '${img.name}', used as ${img.usages.join(', ')} (it takes ${takes.join(', ')})`);
        }
        // A KTX2 file does not say which channels hold a normal map's X and Y: its level 0 is compared with the image.
        if (f.family === 'astc' && serves.includes('normal')) {
          const owner = modelFiles[imageModel[i]];
          chargeDecode(owner, img.width, img.height, `reading normal map '${img.name}'`);
          chargeDecode(owner, v.width, v.height, `checking ASTC normal map '${img.name}'`);
          checkAstcNormal(v.where, img.name, img, v, codecs);
        }
        // An ASTC block that needs HDR or is illegal shows differently per backend: every block is read.
        if (f.family === 'astc') {
          chargeSteps(modelFiles[imageModel[i]], v.levels.reduce((n, l) => n + l.length / 16, 0), `checking ASTC blocks of '${img.name}'`);
          checkAstcBlocks(v.where, v);
        }
        const twice = given.findIndex((o) => o.format === v.format);
        if (twice < g) throw new GlbError(`${v.where}: image '${img.name}' already has ${a(v.format)} variant, from ${given[twice].file}`);
        const other = given.findIndex((o, k) => k < g && BLOCK_FORMAT_INFO[o.format].family === f.family && serves.some((u) => BLOCK_FORMAT_INFO[o.format].uses.includes(u)));
        if (other >= 0) {
          throw new GlbError(`${v.where}: image '${img.name}' already has ${a(given[other].format)} variant, from ${given[other].file}, for the same use; a family has one variant per use`);
        }
        if (img.width > 0 && img.height > 0 && v.width * img.height !== v.height * img.width) {
          later.warnings.push(`${v.where}: ${v.width} × ${v.height} is not the shape of image '${img.name}' (${img.width} × ${img.height}); devices that load it sample it stretched`);
        }
      }
      // The variants it should have: one per use in each family asked for or given for it, or in each of the pack's
      // families when images are to be left out (an image is left out only when they are all there).
      const own = new Set(given.map((v) => BLOCK_FORMAT_INFO[v.format].family));
      const active = leaveOut ? packFamilies : BLOCK_FAMILIES.filter((f) => (families as readonly string[]).includes(f) || own.has(f));
      const slots = active.flatMap((family) => uses.map((use) => ({ family, use })));
      if (slots.length === 0) {
        steps.push({ image: i, warnings: later.warnings, texture: -1, slots, given });
        continue;
      }
      // What the packer makes: each slot no given variant fills, in a family it was asked to make.
      const requests = slots.flatMap(({ family, use }) =>
        (families as readonly string[]).includes(family) && givenFor(given, family, use) === undefined ? [{ family: family as TextureCompressionName, use }] : []);
      // An impostor atlas's chain stops while a tile is 4 texels and keeps its alpha-tested coverage.
      const grid = impostorGrid.get(i);
      const chain: MipChainBuilder | undefined = grid === undefined ? undefined
        : (rgba, w, _h, srgb) => impostorMipChain(rgba, w, grid, img.usages.includes('impostorColor') ? IMPOSTOR_CUTOFF : 0, srgb);
      let plan: VariantPlan;
      try {
        plan = planVariants(img, requests, chain, {
          astcBlock: options.astcBlock,
          charge: (count) => chargeVariants(modelFiles[imageModel[i]], img.width, img.height, count, `block compression of image '${img.name}'`),
        });
      } catch (e) {
        // A refusal past the input loop still names the file whose image it is.
        throw inImage(modelFiles[imageModel[i]].file, img.name, e);
      }
      steps.push({ image: i, warnings: later.warnings, texture: toEncode.length, slots, given });
      toEncode.push({ plan, file: modelFiles[imageModel[i]].file, name: img.name });
    }
  }
  return { families, leaveOut, steps, textures: toEncode, shared };
}

/** The variants of every image stored from their blocks (one entry per planned texture), with their warnings. */
export function storeVariants(build: PackBuild, planned: PlannedVariants, encoded: readonly EncodedTexture[]): StoredVariants {
  const { options, warn, addSection, images, models, imageSection, imageModel } = build;
  const { families, leaveOut, steps, textures: toEncode } = planned;
  const variantSections: { format: TocTextureVariant['format']; seq: number; width: number; height: number; levels: { offset: number; length: number }[] }[][] = [];
  const dropped = new Set<number>([...planned.shared].map((i) => imageSection[i]));
  const textureVariants: TextureVariantStats[] = [];
  for (const { image: i, warnings: deferred, texture, slots, given } of steps) {
    const img = images.images[i];
    for (const m of deferred) warn(m);
    if (texture < 0) continue;
    const built = variantsOf(toEncode[texture].plan, encoded[texture].layout, encoded[texture].blocks);
    for (const w of built.warnings) warn(`image '${img.name}': ${w}`);
    const filled = slots.map(({ family, use }) => givenFor(given, family, use) ?? built.variants.find((b) => b.family === family && b.uses.includes(use)));
    // Each variant once, in the order of the slots it fills: a linear ASTC variant may fill data and normal slots.
    const stored = [...new Set(filled.filter((v) => v !== undefined))].map((v) => ({ ...v, given: given.includes(v as (typeof given)[number]) }));
    build.currentModel = imageModel[i];
    variantSections[i] = stored.map((v) => {
      const levels: { offset: number; length: number }[] = [];
      let offset = 0;
      for (const l of v.levels) { levels.push({ offset, length: l.length }); offset += l.length; }
      const bytes = new Uint8Array(offset);
      v.levels.forEach((l, k) => bytes.set(l, levels[k].offset));
      const seq = addSection({ name: `image/${models[imageModel[i]].name}/${img.name}/${v.format}`, kind: 'image', bytes, compressible: true });
      return { format: v.format, seq, width: v.width, height: v.height, levels };
    });
    // The slots left empty, by the formats that would fill them (BC's by name), and why.
    const empty = slots.filter((_, k) => filled[k] === undefined);
    const made = (family: string): boolean => (families as readonly string[]).includes(family);
    const missing = [...new Set(empty.map(({ family, use }) => variantName(family, use, made(family) ? options.astcBlock ?? [4, 4] : undefined)))];
    const reasons = new Set(empty.map(({ family }) => {
      const reason = made(family) ? built.skipped[family as TextureCompressionName] ?? 'not made'
        : (TEXTURE_COMPRESSION_NAMES as readonly string[]).includes(family) ? `not given, and not asked to make (--compress ${family})` : 'not given';
      return reason;
    }));
    const reason = [...reasons].join('; ');
    // Left out only when every format its uses need is stored.
    const image = !leaveOut || missing.length > 0;
    if (!image) dropped.add(imageSection[i]);
    if (missing.length > 0 && (families.length > 0 || leaveOut)) {
      warn(`image '${img.name}': no ${missing.join(', ')} variant (${reason}); its image is stored and loads in its place`);
    }
    textureVariants.push({
      name: `${models[imageModel[i]].name}/${img.name}`,
      variants: stored.map((v) => ({ format: v.format, bytes: v.levels.reduce((n, l) => n + l.length, 0), given: v.given })),
      missing, reason, image,
    });
  }
  return { variantSections, dropped, shared: planned.shared, textureVariants };
}
