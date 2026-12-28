// GPU-native variants of a pack's textures (TocTexture.variants): what an image needs for the ways the pack's
// materials sample it, made from its pixels with the block encoders (bc.ts, etc2.ts, astc.ts) over the mip chain the
// engine would make (mips.ts). The reader loads one in place of the image on a device that samples its family
// (chooseTextureVariant). An image has up to three uses (imageUses), and a family serves each with one variant
// (src/gpu/block-formats.ts):
//
//                    sRGB colour (base colour,     linear data (occlusion,           normal map, the base's or the
//                    emissive, specular), mips     metallic-roughness, transmission, coat's (X and Y; the shader
//                    filtered in linear light      thickness, the coat's)            reconstructs Z)
//   bc               bc7-rgba-unorm-srgb           bc7-rgba-unorm                    bc5-rg-unorm
//   etc2, opaque     etc2-rgb8unorm-srgb           etc2-rgb8unorm                    eac-rg11unorm
//   etc2, alpha      etc2-rgba8unorm-srgb          etc2-rgba8unorm                   eac-rg11unorm
//   astc             astc-WxH-unorm-srgb           astc-WxH-unorm                    astc-WxH-unorm (X in R, Y in G)
//
// ETC2 takes RGB8 (8 bytes a block) for an image whose every texel has alpha 255, RGBA8 otherwise. ASTC takes the
// footprint VariantOptions.astcBlock gives (4 × 4 by default); an image whose sides are not whole blocks of it takes
// 4 × 4 when they are multiples of 4, and the packer says so. One ASTC variant serves an image's data and normal use
// alike (encoded as RGBA then; as X and Y alone for a normal map only).
//
// Made from PNG sources only: a JPEG or WebP image keeps its image alone, and so does one whose sides are not
// multiples of 4 (a block-compressed texture is a whole number of 4 × 4 blocks at least). A variant can also be given
// pre-encoded, as a KTX2 file (ktx2.ts, PackInput.textureVariants); it is stored as given and not made here, but a
// given ASTC normal map is first compared with its PNG image (checkAstcNormal), since a KTX2 file does not say
// which channels hold its X and Y. A texture's variants are planned and charged before its image is decoded
// (planVariants), its image is decoded and cut into encode jobs, one a level (variantJobs, encodeJob), and the blocks
// are put together (variantsOf): a build may encode the jobs in other threads, through an EncodeRunner or pack workers.

import type { TextureBlockFormat, TextureUsage } from '../asset/pack-format.ts';
import { BLOCK_FORMAT_INFO, type BlockFamily, type BlockUse } from '../asset/texture-variant-formats.ts';
import { encodeAstc } from './astc.ts';
import { astcBlockClass, decodeAstc, isAstcFootprint } from './astc-decode.ts';
import { encodeBc5, encodeBc7 } from './bc.ts';
import { requireCodec, type PackCodecs } from './codecs.ts';
import { encodeEacRg11, encodeEtc2Rgb, encodeEtc2Rgba } from './etc2.ts';
import { GlbError } from './glb.ts';
import { mipChain, type MipLevel } from './mips.ts';
import { decodePngPixels } from './png-pixels.ts';

// The families, with the checks of a build's options (build-arguments.ts), which the pack workers' client loads alone.
import { TEXTURE_COMPRESSION_NAMES, type TextureCompressionName } from './build-arguments.ts';
export { TEXTURE_COMPRESSION_NAMES, type TextureCompressionName };

/** How the packer makes the variants of the families it is asked for (BuildOptions.astcBlock). */
export interface VariantOptions {
  /** Charge the requested variants with a valid footprint before decoding their image. */
  readonly charge?: (count: number) => void;
  /** ASTC's footprint, [width, height] in texels: one of the 14 (ASTC_FOOTPRINTS). Default [4, 4]. */
  readonly astcBlock?: readonly [number, number];
}

/** Whether [w, h] is one of ASTC's 14 2D footprints. */
export function isAstcBlock(block: readonly number[]): boolean {
  return block.length === 2 && isAstcFootprint(block[0], block[1]);
}

/**
 * The format the packer makes for `use` in `family`, or null for a family it does not make. ETC2 colour and data take
 * RGB8 for an `opaque` image (every texel's alpha 255), RGBA8 otherwise; ASTC the footprint `astcBlock`.
 */
export function madeFormat(
  family: BlockFamily, use: BlockUse, opaque = false, astcBlock: readonly [number, number] = [4, 4],
): TextureBlockFormat | null {
  const srgb = use === 'srgb' ? '-srgb' : '';
  if (family === 'bc') return use === 'srgb' ? 'bc7-rgba-unorm-srgb' : use === 'linear' ? 'bc7-rgba-unorm' : 'bc5-rg-unorm';
  if (family === 'etc2') return use === 'normal' ? 'eac-rg11unorm' : `etc2-${opaque ? 'rgb8' : 'rgba8'}unorm${srgb}` as TextureBlockFormat;
  if (family === 'astc') return `astc-${astcBlock[0]}x${astcBlock[1]}-unorm${srgb}` as TextureBlockFormat;
  return null;
}

/**
 * What a slot of `use` in `family` would hold, for a message about one left empty: BC's format, ETC2's two choices
 * (RGB8 or RGBA8, by the image's alpha), ASTC's format in the footprint the packer makes (`astcBlock`), or in any
 * footprint when it makes none.
 */
export function variantName(family: BlockFamily, use: BlockUse, astcBlock?: readonly [number, number]): string {
  if (family === 'etc2' && use !== 'normal') {
    const allowed = `${madeFormat(family, use, true)} or ${madeFormat(family, use, false)}`;
    return allowed;
  }
  if (family === 'astc' && astcBlock === undefined) return `astc-<W>x<H>-unorm${use === 'srgb' ? '-srgb' : ''}`;
  return madeFormat(family, use, false, astcBlock)!;
}

/** One level to encode: its RGBA8 texels in a block format. */
export interface EncodeJob {
  readonly format: TextureBlockFormat;
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** 'rg' for a normal map's X and Y alone (ASTC), 'rgba' otherwise. */
  readonly channels: 'rgba' | 'rg';
  /** For messages: the name of the image, and the level (0 the largest). */
  readonly name?: string;
  readonly level?: number;
}

/**
 * Runs encode jobs and returns each one's blocks, in order, as encodeJob gives them. Each block is encoded on its own
 * and a level's blocks are stored row by row, so a runner may cut a level into bands of whole block rows (the last
 * band keeping the level's last rows), encode them anywhere, and join their blocks in order: the bytes are the same.
 */
export type EncodeRunner = (jobs: readonly EncodeJob[]) => Uint8Array[];

/** The blocks of one encode job, with the encoder of its format. */
export function encodeJob(job: EncodeJob): Uint8Array {
  const { format, rgba, width, height } = job, f = BLOCK_FORMAT_INFO[format];
  if (f.family === 'astc') return encodeAstc(rgba, width, height, { block: [f.blockWidth, f.blockHeight], srgb: f.srgb, channels: job.channels });
  switch (format) {
    case 'bc7-rgba-unorm-srgb': case 'bc7-rgba-unorm': return encodeBc7(rgba, width, height);
    case 'bc5-rg-unorm': return encodeBc5(rgba, width, height);
    case 'etc2-rgb8unorm-srgb': case 'etc2-rgb8unorm': return encodeEtc2Rgb(rgba, width, height);
    case 'etc2-rgba8unorm-srgb': case 'etc2-rgba8unorm': return encodeEtc2Rgba(rgba, width, height);
    case 'eac-rg11unorm': return encodeEacRg11(rgba, width, height);
    default: throw new GlbError(`the packer has no encoder for ${format}; give such a variant pre-encoded (PackInput.textureVariants)`);
  }
}

/** Runs encode jobs one after the other in this thread. */
export const encodeInThread: EncodeRunner = (jobs) => jobs.map(encodeJob);

export interface BuiltVariant {
  readonly format: TextureBlockFormat;
  /** Its family, and the uses of the image it was made for. */
  readonly family: TextureCompressionName;
  readonly uses: readonly BlockUse[];
  readonly width: number;
  readonly height: number;
  /** Blocks of each level, largest first, down to 1 × 1. */
  readonly levels: Uint8Array[];
}

export interface TextureVariantResult {
  readonly variants: BuiltVariant[];
  /** Per family asked for and not made, why (a JPEG image, sides that are not whole blocks). */
  readonly skipped: Partial<Record<TextureCompressionName, string>>;
  /** What the packer chose otherwise than asked (an ASTC footprint the image is not whole blocks of), for warnings. */
  readonly warnings: string[];
}

/** A variant the packer is asked for: a use of the image in a family it makes. */
export interface VariantRequest {
  readonly family: TextureCompressionName;
  readonly use: BlockUse;
}

const SRGB: readonly TextureUsage[] = ['baseColor', 'emissive', 'specular', 'specularColor', 'sheenColor', 'impostorColor'];
// An impostor's normal atlas keeps its four channels (normal, depth, coverage): BC7, not BC5.
const LINEAR: readonly TextureUsage[] = ['occlusion', 'metallicRoughness', 'transmission', 'thickness', 'clearcoat', 'clearcoatRoughness', 'sheenRoughness', 'diffuseRoughness', 'iridescence', 'iridescenceThickness', 'anisotropy', 'impostorNormal', 'bump'];

/** The uses of an image sampled as `usages`, in the order sRGB colour, linear data, normal map. */
export function imageUses(usages: readonly TextureUsage[]): BlockUse[] {
  const out: BlockUse[] = [];
  if (usages.some((u) => SRGB.includes(u))) out.push('srgb');
  if (usages.some((u) => LINEAR.includes(u))) out.push('linear');
  if (usages.includes('normal') || usages.includes('clearcoatNormal')) out.push('normal');
  return out;
}

/**
 * The formats the packer makes in `families` for an image used as `usages`, each once, for an opaque image (ETC2 RGB8)
 * and ASTC's default footprint.
 */
export function neededFormats(usages: readonly TextureUsage[], families: readonly TextureCompressionName[]): TextureBlockFormat[] {
  const out: TextureBlockFormat[] = [];
  for (const family of TEXTURE_COMPRESSION_NAMES) {
    if (!families.includes(family)) continue;
    for (const use of imageUses(usages)) {
      const format = madeFormat(family, use, true);
      if (format !== null && !out.includes(format)) out.push(format);
    }
  }
  return out;
}

/** Makes the mip chain of a variant: mipChain's by default; an impostor atlas has its own (impostor.ts impostorMipChain). */
export type MipChainBuilder = (rgba: Uint8Array, width: number, height: number, srgb: boolean) => MipLevel[];

/** The encoded image a texture's variants are made from. */
export interface VariantImage {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly name?: string;
}

/**
 * A texture's variants as far as they are known before its image is decoded (planVariants): the requests it makes
 * from its pixels, and why it makes none of the others. Making them takes three steps, which a build may run in other
 * threads or at other times: variantJobs decodes the image and gives the encode jobs, an EncodeRunner encodes them,
 * and variantsOf puts the blocks together.
 */
export interface VariantPlan {
  readonly image: VariantImage;
  readonly requests: readonly VariantRequest[];
  /** The requests made from the decoded image; empty when it makes none. */
  readonly made: readonly VariantRequest[];
  /** The ASTC footprint its ASTC variants take: the one asked for, or 4 × 4 (null when no footprint fits). */
  readonly astcBlock: readonly [number, number] | null;
  readonly skipped: Partial<Record<TextureCompressionName, string>>;
  readonly warnings: readonly string[];
  readonly chainOf: MipChainBuilder;
}

/**
 * What a plan's jobs make once encoded, without their pixels: each variant's format, family, uses and number of levels,
 * in the order its jobs come; or, when the image could not be decoded, why (every request then skipped for it).
 */
export interface VariantLayout {
  readonly variants: readonly { readonly format: TextureBlockFormat; readonly family: TextureCompressionName; readonly uses: readonly BlockUse[]; readonly levels: number }[];
  readonly width: number;
  readonly height: number;
  readonly failed: { readonly reason: string } | null;
}

/**
 * The variants of an encoded image for `requests`, decided before its pixels are read: the PNG images that are whole
 * blocks of each family's footprint get theirs made; the others are skipped with the reason. `options.charge` is called
 * with the number of requests it makes, before anything is decoded.
 */
export function planVariants(
  image: VariantImage,
  requests: readonly VariantRequest[],
  chainOf: MipChainBuilder = mipChain,
  options: VariantOptions = {},
): VariantPlan {
  const warnings: string[] = [], skipped: Partial<Record<TextureCompressionName, string>> = {};
  const plan = (made: readonly VariantRequest[], astcBlock: readonly [number, number] | null): VariantPlan =>
    ({ image, requests, made, astcBlock, skipped, warnings, chainOf });
  const none = (why: string): VariantPlan => {
    for (const r of requests) skipped[r.family] = why;
    return plan([], null);
  };
  if (requests.length === 0) return plan([], null);
  if (image.mimeType !== 'image/png') return none(`${image.mimeType === 'image/avif' ? 'an' : 'a'} ${image.mimeType.slice(6).toUpperCase()} image; variants are made from PNG images`);
  // Level 0 must be whole blocks: 4 × 4 for BC and ETC2; ASTC's footprint asked for, else 4 × 4, which the packer says.
  const { width: w, height: h } = image, fours = w % 4 === 0 && h % 4 === 0;
  const asked = options.astcBlock ?? [4, 4], whole = w % asked[0] === 0 && h % asked[1] === 0;
  const astcBlock: readonly [number, number] | null = whole ? asked : fours ? [4, 4] : null;
  const made = requests.filter((r) => (r.family === 'astc' ? astcBlock !== null : fours));
  for (const r of requests) {
    if (made.includes(r)) continue;
    const reason = r.family === 'astc' && (asked[0] !== 4 || asked[1] !== 4)
      ? `${w} × ${h} is not a whole number of ${asked[0]} × ${asked[1]} blocks, nor of 4 × 4` : `${w} × ${h} is not a whole number of 4 × 4 blocks`;
    skipped[r.family] = reason;
  }
  if (made.length === 0) return plan([], astcBlock);
  options.charge?.(made.length);
  if (astcBlock !== null && astcBlock !== asked && made.some((r) => r.family === 'astc')) {
    warnings.push(`${w} × ${h} is not a whole number of ${asked[0]} × ${asked[1]} blocks; its ASTC variants use 4 × 4 blocks`);
  }
  return plan(made, astcBlock);
}

/**
 * The encode jobs of a plan, one a level of each variant, in the order variantsOf takes their blocks, and what they
 * make. A PNG image is decoded with the inflate codec; one that cannot be decoded gives no jobs and its reason. The
 * same plan gives the same jobs each time.
 */
export function variantJobs(plan: VariantPlan, codecs: PackCodecs): { jobs: EncodeJob[]; layout: VariantLayout } {
  if (plan.made.length === 0) return { jobs: [], layout: { variants: [], width: 0, height: 0, failed: null } };
  // Resolved outside the try: a missing decoder is a refusal, not a reason to store the image alone.
  const inflate = requireCodec(codecs, 'inflate', 'a block-compressed variant made from a PNG image');
  let pixels;
  try {
    pixels = decodePngPixels(plan.image.bytes, inflate);
  } catch (e) {
    return { jobs: [], layout: { variants: [], width: 0, height: 0, failed: { reason: (e as Error).message } } };
  }
  const { width, height, rgba } = pixels;
  // ETC2: RGB8 when every texel is opaque.
  let opaque = true;
  if (plan.made.some((r) => r.family === 'etc2')) for (let i = 3; i < rgba.length && opaque; i += 4) opaque = rgba[i] === 255;
  // One variant per format, in the order of the requests, with the uses it serves.
  const wanted: { format: TextureBlockFormat; family: TextureCompressionName; uses: BlockUse[] }[] = [];
  for (const { family, use } of plan.made) {
    const format = madeFormat(family, use, opaque, plan.astcBlock ?? undefined)!;
    const known = wanted.find((k) => k.format === format);
    if (known) known.uses.push(use);
    else wanted.push({ format, family, uses: [use] });
  }
  // Every level of every variant. A normal map's ASTC variant stores X and Y alone, unless it also serves the image's
  // data.
  const chains = wanted.map((k) => plan.chainOf(rgba, width, height, BLOCK_FORMAT_INFO[k.format].srgb));
  const jobs = wanted.flatMap((k, j) => chains[j].map((l, level): EncodeJob => ({
    format: k.format, rgba: l.rgba, width: l.width, height: l.height, channels: k.uses.length === 1 && k.uses[0] === 'normal' ? 'rg' : 'rgba',
    name: plan.image.name, level,
  })));
  return { jobs, layout: { variants: wanted.map((k, j) => ({ ...k, levels: chains[j].length })), width, height, failed: null } };
}

/** The variants of a plan from the blocks of the jobs variantJobs gave (`layout`), in their order. */
export function variantsOf(plan: VariantPlan, layout: VariantLayout, blocks: readonly Uint8Array[]): TextureVariantResult {
  if (layout.failed !== null) {
    const skipped = { ...plan.skipped };
    for (const r of plan.requests) skipped[r.family] = layout.failed.reason;
    return { variants: [], skipped, warnings: [...plan.warnings] };
  }
  let next = 0;
  const variants = layout.variants.map((k): BuiltVariant => ({
    format: k.format, family: k.family, uses: k.uses, width: layout.width, height: layout.height,
    levels: Array.from({ length: k.levels }, () => blocks[next++]),
  }));
  return { variants, skipped: { ...plan.skipped }, warnings: [...plan.warnings] };
}

/**
 * How far a given ASTC normal map's level 0 may be from its PNG image in R and in G, where the shader reads X and Y:
 * each channel's mean, and the worst of both, in steps of 1/255. Each channel apart, since a file with X and Y in other
 * channels still has one of them right. Our own encoder's normal maps (X and Y alone) come to at most 3.3 per channel
 * and 50 at worst on the example pack's normal map (bench/gen/compressed-pack.ts, 120 × 120) in the square footprints
 * up to 12 × 12, and to 19.7 and 99 on a finer one (blurred noise); the same maps with X in R, G and B and Y in A, as
 * ASTC encoders commonly store a normal map, or with Y in R, G and B and X in A, come to 35 or more in one channel.
 */
export const ASTC_NORMAL_LIMIT = { mean: 26, worst: 128 } as const;

/**
 * Refuses a pre-encoded ASTC normal map (`where`, of image `name`) whose level 0, decoded (decodeAstc, linear), is not
 * within ASTC_NORMAL_LIMIT of its PNG image's R and G, and one without a PNG of its size to compare with: a KTX2 file
 * does not say which channels hold its X and Y. Each refusal says what was compared and found.
 */
export function checkAstcNormal(
  where: string,
  name: string,
  image: { readonly bytes: Uint8Array; readonly mimeType: string },
  variant: { readonly format: TextureBlockFormat; readonly width: number; readonly height: number; readonly levels: readonly Uint8Array[] },
  codecs: PackCodecs,
): void {
  if (image.mimeType !== 'image/png') {
    throw new GlbError(`${where}: image '${name}' is a normal map, and its ASTC variant is taken only when it holds X in R and Y in G, where the shader reads them; its image is ${image.mimeType}, and only a PNG image can be compared with it: give a BC5 or EAC RG11 variant, or let the image load`);
  }
  const inflate = requireCodec(codecs, 'inflate', 'an ASTC normal-map variant compared with its PNG image');
  let pixels;
  try {
    pixels = decodePngPixels(image.bytes, inflate);
  } catch (e) {
    throw new GlbError(`${where}: image '${name}' is a normal map, and its ASTC variant is compared with its PNG image, which could not be read (${(e as Error).message}): give a BC5 or EAC RG11 variant`);
  }
  const { width, height, rgba } = pixels;
  if (variant.width !== width || variant.height !== height) {
    throw new GlbError(`${where}: image '${name}' is a normal map, and its ASTC variant is taken only when it holds X in R and Y in G, where the shader reads them; its level 0 is ${variant.width} × ${variant.height} and the image ${width} × ${height}, so they cannot be compared texel by texel: give one of the image's size, a BC5 or EAC RG11 variant, or let the image load`);
  }
  const f = BLOCK_FORMAT_INFO[variant.format];
  const decoded = decodeAstc(variant.levels[0], width, height, f.blockWidth, f.blockHeight, false);
  const sum = [0, 0];
  let worst = 0;
  for (let t = 0; t < width * height; t++) {
    for (let c = 0; c < 2; c++) {
      const e = Math.abs(Math.round(decoded[t * 4 + c] / 257) - rgba[t * 4 + c]);
      sum[c] += e;
      if (e > worst) worst = e;
    }
  }
  const r = sum[0] / (width * height), g = sum[1] / (width * height);
  if (r > ASTC_NORMAL_LIMIT.mean || g > ASTC_NORMAL_LIMIT.mean || worst > ASTC_NORMAL_LIMIT.worst) {
    throw new GlbError(`${where}: image '${name}' is a normal map, and its ASTC variant is taken only when it holds X in R and Y in G, where the shader reads them; its level 0 decodes ${r.toFixed(1)} from the image's R and ${g.toFixed(1)} from its G on average, and up to ${worst}, in steps of 1/255 (at most ${ASTC_NORMAL_LIMIT.mean} in each and ${ASTC_NORMAL_LIMIT.worst} are taken), so its X and Y are likely in other channels: store X in R and Y in G, give a BC5 or EAC RG11 variant, or let the image load`);
  }
}

/**
 * Refuses a pre-encoded ASTC variant (`where`) that holds a block needing HDR or an illegal encoding (astcBlockClass):
 * a device in the LDR profile shows such a block as magenta, one that runs a linear texture in HDR mode decodes it as
 * HDR or as NaNs (WebGL 2 on Apple M5 does), and a NaN in a data texture spreads through lighting and temporal passes.
 * Names the level and the block, by index and by column and row. About 80 ms a megapixel at 4 × 4.
 */
export function checkAstcBlocks(
  where: string, variant: { readonly format: TextureBlockFormat; readonly width: number; readonly levels: readonly Uint8Array[] },
): void {
  const f = BLOCK_FORMAT_INFO[variant.format];
  for (let l = 0; l < variant.levels.length; l++) {
    const level = variant.levels[l], across = Math.ceil(Math.max(1, variant.width >> l) / f.blockWidth);
    for (let b = 0; b * 16 < level.length; b++) {
      const kind = astcBlockClass(level, b * 16, f.blockWidth, f.blockHeight);
      if (kind === 'hdr') {
        throw new GlbError(`${where}: level ${l}, block ${b} (column ${b % across}, row ${Math.floor(b / across)}) needs HDR, which a device shows as magenta on one backend and decodes as HDR on another; give a file of LDR blocks`);
      }
      if (kind === 'illegal') {
        throw new GlbError(`${where}: level ${l}, block ${b} (column ${b % across}, row ${Math.floor(b / across)}) is an illegal ASTC encoding, which a device shows as magenta on one backend and as NaN on another, where it spreads through lighting; give a file of LDR blocks`);
      }
    }
  }
}
