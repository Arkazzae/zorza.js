// Turns prepared GLBs into one pack. Each input becomes a model with its
// meshes (one per vertex layout and skin), materials, skeleton and clips;
// images are shared pack-wide by content hash. Instanced nodes
// (EXT_mesh_gpu_instancing) are expanded into one baked placement per instance.
// A model whose clips move plain nodes gets a skeleton made from those nodes.
//
// A build runs in three parts (buildPack runs them in a row): preparePack reads every input up to the texture encode
// jobs, the jobs are encoded (an EncodeRunner, or pack workers: workers.ts), and finishPack makes the pack from the
// blocks.
//
// Compression and decompression go through BuildOptions.codecs (codecs.ts), and the packer's own deflate, inflate and
// Zstandard decompressor where the caller gives none.
//
// Section order is loading priority (ARCHITECTURE.md §8), since the reader
// hands sections out as a sequential stream delivers them:
//   'priority' (default): every model's geometry and skeleton in input order,
//     then small images and clips per model, then large images, smallest first;
//   'input': model by model in input order (geometry, skeleton, images, clips).

import { PACK_VERSION, vertexAttributeNameProblem } from '../asset/pack-format.ts';
import { BLOCK_FAMILIES, BLOCK_FORMAT_INFO, formatsServing, type BlockFamily, type BlockUse } from '../asset/texture-variant-formats.ts';
import { customSignature } from '../asset/vertex-streams.ts';
import type {
  PackToc,
  TocClip,
  TocMaterial,
  TocMesh,
  TocImpostor,
  TocLines,
  TocModel,
  TocSkeleton,
  TocTextureVariant,
  TocVolume,
  Vec3,
  VertexLayoutName,
} from '../asset/pack-format.ts';
import { resolveCodecs, type PackCodecs, type ResolvedCodecs } from './codecs.ts';
import { GlbError, chargeBytes, chargeSteps, parseGlb, readFloatAccessor, readNodes } from './glb.ts';
import type { Glb, NodeInfo, PackBudget } from './glb.ts';
import { checkInputs } from './build-arguments.ts';
import {
  budgetLimits, chargeDecode, chargeImpostor, chargeMesh, chargePoses, chargeVariants, chargeVolume, checkBudgetOption, meshCost, refuseBeyond,
} from './budget.ts';
import { buildMesh } from './geometry.ts';
import type { MeshBuildStats, PartInput } from './geometry.ts';
import { INSTANCING_EXTENSION, MAX_EXPANDED_VERTICES, readNodeInstances } from './instancing.ts';
import { ImageTable, buildMaterial, textureEntry } from './materials.ts';
import type { BuiltMaterial } from './materials.ts';
import type { Mat4 } from './math.ts';
import { cullRadiusOf, poseBounds } from './pose-bounds.ts';
import type { SkinnedChunk } from './pose-bounds.ts';
import { extractPrimitive } from './primitives.ts';
import { bindToJoint, buildRigidSkeleton, findAnimatedNodes } from './rigid.ts';
import type { RigidSkeleton } from './rigid.ts';
import { resolveSelection, selectedNodeName } from './select.ts';
import type { NodeSelector } from './select.ts';
import { buildClips, buildSkeleton, weightsSkeleton, type MaterialChannels } from './skin.ts';
import { animatedSlotsOf, readPointerChannels } from './pointer.ts';
import type { BuiltSkeleton } from './skin.ts';
import { isIdentity as isIdentityUv } from '../core/math/uv-affine.ts';
import { bakeUv } from './uv.ts';
import { normalFrameTurns } from '../asset/texture-transform.ts';
import { readKtx2, type Ktx2Texture } from './ktx2.ts';
import {
  checkAstcBlocks, checkAstcNormal, encodeInThread, imageUses, isAstcBlock, planVariants, TEXTURE_COMPRESSION_NAMES, variantJobs, variantName,
  variantsOf, type EncodeJob, type EncodeRunner, type MipChainBuilder, type TextureCompressionName, type VariantLayout, type VariantPlan,
} from './texture-variants.ts';
import { bakeImpostor, impostorMipChain, type ImpostorGridKind, type ImpostorPart } from './impostor.ts';
import { decodePngPixels } from './png-pixels.ts';
import { encodeRgbaPng } from './png-write.ts';
import { writePack } from './writer.ts';
import type { SectionInput } from './writer.ts';
import { prepareVolumeSection, type VolumeSidecarInput } from './volume-sidecar.ts';
import { extractLines, LINE_MODES, type SourceLines } from './lines.ts';

export const GENERATOR = 'Zorza.js tools/pack.ts v1';

/** @experimental One GLB file and what to make of it (buildPack). */
export interface PackInput {
  /** File name used in messages and stored as the model source; pass a basename. */
  file: string;
  bytes: Uint8Array;
  /**
   * Nodes of this model the game addresses at run time (a door's hinge, an empty camera mount), by unique name or
   * glTF node index; listed in this order in TocModel.nodes, whose positions are their model-local ids. In a model
   * without a skin each becomes a joint of the skeleton made from its moving nodes (rigid.ts), so the model is one
   * skinned mesh; in a model with a skin each must be a joint of its first skin. Absent or empty: the model is
   * packed as it was without the option, byte for byte.
   */
  nodes?: readonly NodeSelector[];
  /**
   * Application vertex attributes this model's meshes keep (TocMesh.attributes, MeshInput.attributes), by name: `bend`
   * keeps the glTF attribute `_bend` of every primitive that has it, as float32 untouched, in this order. A mesh is made
   * of parts with the same attributes, so parts with and without one are packed into separate meshes. Names follow
   * the pack format's rules (vertexAttributeNameProblem). Absent or empty: every application attribute is ignored with
   * a warning, and the model is packed as it was without the option, byte for byte.
   */
  attributes?: readonly string[];
  /**
   * Bakes the model as an impostor for its distant level (TocModel.impostor, src/pack/impostor.ts): `grid` × `grid`
   * directions over the sphere ('sphere', default) or above the horizon only ('hemisphere'), `tile` texels each, from
   * its static and rigidly animated geometry at rest. Absent: no impostor, and the pack as it was, byte for byte.
   */
  impostor?: { readonly grid: number; readonly tile: number; readonly kind?: ImpostorGridKind };
  /**
   * Pre-encoded block-compressed variants of this model's images (TocTexture.variants): KTX2 files of BC7, BC5, ETC2,
   * EAC RG11 or ASTC LDR levels (ktx2.ts), each stored as given in place of the variant BuildOptions.compress would
   * make for its use.
   */
  textureVariants?: readonly TextureVariantInput[];
  /** Named density grids attached to this glTF input. */
  volumes?: readonly VolumeSidecarInput[];
}

/** A pre-encoded variant of one image of an input (PackInput.textureVariants). */
export interface TextureVariantInput {
  /** The glTF image: its name (image<index> when it has none), or its index in the file's images. */
  image: string | number;
  /** The KTX2 file's name, used in messages; pass a basename. */
  file: string;
  bytes: Uint8Array;
}

export interface MeshStatsEntry extends MeshBuildStats {
  name: string;
  layout: VertexLayoutName;
  /** Pack meshes this group was split into (to keep uint16 indices). */
  chunks: number;
  indexFormats: string[];
  /** Draw calls for the whole group (submeshes over all chunks). */
  submeshes: number;
  hasUv1: boolean;
  /** uv.zw holds COLOR_0 (TocMesh.vertexColors). */
  hasColor: boolean;
  /**
   * uv0 error in texels of the texture it shows worst in (0 when untextured): the error × the texture's larger
   * dimension, and for a texture with a transform the error of each axis through that transform × the texture's
   * size along it, so a texture tiled N times along U sees N times the error of U.
   */
  uv0ErrorTexels: number;
  /** EXT_mesh_gpu_instancing nodes baked into this group and the instances they were expanded to; `instanced` has their cost. */
  instancedNodes: number;
  instances: number;
  /** Vertex and index bytes of the whole group before compression, which the instanced share is measured against. */
  rawBytes: number;
  /**
   * Set for a skinned group whose skeleton has clips: its meshes' bounds cover every clip pose
   * (pose-bounds.ts). Per GPU mesh, the radius the renderer culls an instance with at rest and now.
   */
  poseBounds: { poses: number; clips: number; margin: number; cullRadius: { rest: number; posed: number }[] } | null;
}

export interface AssetStats {
  name: string;
  source: string;
  meshes: MeshStatsEntry[];
  materials: number;
  joints: number;
  clips: { name: string; channels: number; tracks: number; keys: number; duration: number }[];
  /**
   * Set when the skeleton was made from animated nodes (rigid.ts): how many nodes clips move, and how
   * many never-animated nodes above them had to become joints too. With the root they add up to `joints`.
   */
  nodeAnimation: { animatedNodes: number; staticNodes: number } | null;
  /** The selected nodes (TocModel.nodes) by name, in id order; empty without PackInput.nodes. */
  selectedNodes: string[];
  /**
   * Materials with a texture transform or a TEXCOORD_1 texture, by where it is applied (one material can
   * count in several): `baked` into the UVs here, `folded` into the instance record at load, `shader` for a
   * texture placed differently from the material's first one, `refused` when something is not shown as the file asks.
   * `worstTexels` is the largest uv0 quantisation error, in texels, of a texture sampled through a transform
   * (its scale multiplies the error), and `worstMaterial` the material it belongs to ('' when there is none).
   */
  textureTransforms: { baked: number; folded: number; shader: number; refused: number; worstTexels: number; worstMaterial: string };
}

/** uv0 quantisation error, in texels, above which a texture transform's tiling is reported (warning when packing). */
export const UV_TEXEL_LIMIT = 0.5;

/** A texture's block-compressed variants, as packed (BuildOptions.compress). */
export interface TextureVariantStats {
  name: string;
  /** Each variant stored and its decoded bytes, all levels; given when it came pre-encoded (PackInput.textureVariants). */
  variants: { format: string; bytes: number; given: boolean }[];
  /** The formats its usages need that it did not get, and why ('' when it got them all). */
  missing: string[];
  reason: string;
  /** False when the pack stores no image for it (BuildOptions.imageFallback false and every format made). */
  image: boolean;
}

/** @experimental What went into a pack (PackResult.stats). */
export interface PackStats {
  assets: AssetStats[];
  /** One entry per texture that needs a variant; empty without BuildOptions.compress. */
  textureVariants: TextureVariantStats[];
  sections: { name: string; kind: string; rawLength: number; length: number; codec: string }[];
  tocLength: number;
  totalBytes: number;
}

export type SectionOrder = 'priority' | 'input';

/** @experimental The options of buildPack; zorzajs/pack exports them as PackBuildOptions. */
export interface BuildOptions {
  order?: SectionOrder;
  /** Images up to this many bytes count as small and load with the geometry (default 256 KiB). */
  smallImageBytes?: number;
  /**
   * False packs a model whose clips move plain nodes at its rest pose, as static geometry without a
   * skeleton (what a game wants for parked machinery: static meshes are merged and cost 24 bytes a
   * vertex). Default true: such a model becomes one skinned mesh that its clips animate.
   */
  nodeAnimation?: boolean;
  /**
   * Block-compressed variants to store beside each texture's image, for devices that sample them (TocTexture.variants),
   * with their mip chains, from PNG images: 'bc' makes BC7 for colour and data and BC5 for normal maps (desktops);
   * 'astc' ASTC in the footprint `astcBlock`, X and Y alone for a normal map; 'etc2' ETC2 RGB8 for an image whose every
   * texel is opaque and RGBA8 otherwise, and EAC RG11 for normal maps (phones). Several families make a pack every
   * device downloads whole: deliver one family per pack. Default none.
   */
  compress?: readonly TextureCompressionName[];
  /**
   * The footprint of the ASTC variants 'astc' makes, [width, height] in texels: one of ASTC's 14, from [4, 4] (8 bits a
   * texel) to [12, 12] (0.89). An image whose sides are not whole blocks of it takes 4 × 4 when they are multiples of 4,
   * with a warning. Default [4, 4].
   */
  astcBlock?: readonly [number, number];
  /**
   * Runs the block encoding of the variants `compress` makes: given the jobs (one a mip level), returns their blocks in
   * order, as encodeJob gives them. The default encodes them one after the other in the calling thread; the CLI runs
   * them on worker threads (tools/pack/encode-threads.ts). The pack's bytes do not depend on it.
   */
  encode?: EncodeRunner;
  /**
   * False leaves out the image of a texture that got a variant for every way it is sampled, in every family the pack
   * holds (those asked for and those given): a smaller pack that a device without those families cannot load. Default
   * true: every texture keeps its image.
   */
  imageFallback?: boolean;
  /**
   * The compression codecs the packer uses (codecs.ts); the CLI passes Node's zlib, and its packs match it byte for
   * byte. A codec left out is the packer's own: deflateRaw (src/pack/deflate.ts), inflate (src/pack/inflate.ts) and
   * zstdDecompress (src/pack/zstd.ts), whose packs read the same and have other bytes. Default: the packer's own codecs.
   */
  codecs?: PackCodecs;
  /**
   * What packing each input file may cost beyond reading its bytes: `bytes` of arrays sized by counts the file
   * declares (accessors, instances, morph targets, decoded images and their mips, impostor atlases, the mesh builder's
   * work) and `steps` of loops whose lengths it sets. Each file has its own; a file past either is refused with a
   * GlbError naming it, what it asked for and the totals. Absolute numbers that replace the defaults, which grow with
   * the file (its GLB and the sidecar files it brings) between a floor and a cap (glb.ts defaultBudget). Default: those.
   */
  budget?: PackBudget;
}

interface PendingSection {
  input: SectionInput;
  model: number;
  group: 'geometry' | 'image' | 'clip' | 'volume';
  seq: number;
}

/** @experimental A pack's bytes, its TOC, what went into it, and the warnings about its input. */
export interface PackResult {
  bytes: Uint8Array;
  toc: PackToc;
  stats: PackStats;
  warnings: string[];
}

function modelNameOf(json: any, file: string): string {
  const candidates = [json.asset?.extras?.name, json.extras?.name, json.scenes?.[json.scene ?? 0]?.extras?.name];
  for (const c of candidates) if (typeof c === 'string' && c.trim()) return c.trim();
  const base = file.replace(/\\/g, '/').split('/').pop() as string;
  return base.replace(/\.glb$/i, '');
}

/**
 * Morph targets of a glTF mesh: how many each of its primitives has. glTF requires the same number in every
 * primitive (they share the mesh's weights); a mesh that breaks that is refused.
 */
function targetCountOf(file: string, meshDefs: any[], meshIndex: number): number {
  const mesh = meshDefs[meshIndex];
  if (!Array.isArray(mesh?.primitives)) return 0;
  const counts = mesh.primitives.map((p: any) => (Array.isArray(p?.targets) ? p.targets.length : 0));
  if (counts.some((c: number) => c !== counts[0])) {
    throw new GlbError(
      `${file}: meshes[${meshIndex}]${typeof mesh.name === 'string' ? ` ('${mesh.name}')` : ''}: its primitives have different numbers of morph targets ` +
        `(${counts.join(', ')}); glTF requires the same number in every primitive of a mesh`,
    );
  }
  // A clip's weights channel counts the weights it drives in 16 bits of its path word (skin.ts), so 65,536 would wrap.
  if ((counts[0] ?? 0) > MAX_MORPH_TARGETS) {
    throw new GlbError(
      `${file}: meshes[${meshIndex}]${typeof mesh.name === 'string' ? ` ('${mesh.name}')` : ''}: has ${counts[0]} morph targets; ` +
        `a pack holds at most ${MAX_MORPH_TARGETS} for a mesh`,
    );
  }
  return counts[0] ?? 0;
}

/** Morph targets a mesh may have in a pack: what a clip's weights channel can count (bits 16–31 of its path word). */
const MAX_MORPH_TARGETS = 65535;

/** Distinct warnings a pack lists; a file can give one per primitive, and thousands help no one. */
const MAX_WARNINGS = 1000;

/** What a part costs beyond its arrays: its records, its name and its place in the group lists. */
const PART_RECORD_BYTES = 512;
/** Primitive modes extracted as triangles (primitives.ts): list, strip and fan. */
const TRIANGLE_MODES: readonly unknown[] = [4, 5, 6];

/** Hermite basis functions h10 and h11 reach at most 4/27 in magnitude on [0, 1]. */
const HERMITE_TANGENT_REACH = 4 / 27;

/**
 * The weights clips give each morphed node's targets: per node, two per target, the lowest and highest
 * value any 'weights' channel reaches (+∞ and −∞ for a target no channel animates). Step and linear
 * channels reach their key values; a cubic-spline segment stays within its end values widened by 4/27 of
 * each end's tangent times the segment's length. Malformed channels are skipped here: buildClips reports them.
 */
function scanWeightKeys(glb: Glb, morphTargets: ReadonlyMap<number, number>): Map<number, Float64Array> {
  const out = new Map<number, Float64Array>();
  for (const anim of glb.json.animations ?? []) {
    if (!Array.isArray(anim?.channels) || !Array.isArray(anim.samplers)) continue;
    for (const ch of anim.channels) {
      const node = ch?.target?.node;
      const T = morphTargets.get(node);
      if (ch?.target?.path !== 'weights' || T === undefined) continue;
      let range = out.get(node);
      if (!range) {
        range = new Float64Array(T * 2);
        for (let t = 0; t < T; t++) { range[t * 2] = Infinity; range[t * 2 + 1] = -Infinity; }
        out.set(node, range);
      }
      const sampler = anim.samplers[ch.sampler];
      let times: Float32Array, values: Float32Array;
      try {
        times = readFloatAccessor(glb, sampler?.input, 'weights input', ['SCALAR']).data;
        values = readFloatAccessor(glb, sampler?.output, 'weights output', ['SCALAR']).data;
      } catch {
        continue;
      }
      const keys = times.length;
      const r = range;
      const reach = (t: number, lo: number, hi: number): void => {
        if (lo < r[t * 2]) r[t * 2] = lo;
        if (hi > r[t * 2 + 1]) r[t * 2 + 1] = hi;
      };
      if (sampler.interpolation === 'CUBICSPLINE') {
        if (values.length !== keys * 3 * T) continue;
        for (let k = 0; k < keys; k++) {
          for (let t = 0; t < T; t++) {
            const v = values[(k * 3 + 1) * T + t];
            reach(t, v, v);
            if (k + 1 === keys) continue;
            const dt = times[k + 1] - times[k];
            const p1 = values[((k + 1) * 3 + 1) * T + t];
            const m = HERMITE_TANGENT_REACH * (Math.abs(values[(k * 3 + 2) * T + t] * dt) + Math.abs(values[((k + 1) * 3) * T + t] * dt));
            reach(t, Math.min(v, p1) - m, Math.max(v, p1) + m);
          }
        }
      } else {
        if (values.length !== keys * T) continue;
        for (let i = 0; i < values.length; i++) reach(i % T, values[i], values[i]);
      }
    }
  }
  return out;
}

/** Two per target: [min(0, default, what clips reach), max(1, default, what clips reach)]. */
function weightRangesOf(defaults: readonly number[], keys: Float64Array | undefined): Float64Array {
  const r = new Float64Array(defaults.length * 2);
  for (let t = 0; t < defaults.length; t++) {
    r[t * 2] = Math.min(0, defaults[t], keys ? keys[t * 2] : 0);
    r[t * 2 + 1] = Math.max(1, defaults[t], keys ? keys[t * 2 + 1] : 1);
  }
  return r;
}

/** Per node, 1 when an ancestor is a joint of one of `skeletons`: one pass, parents first, no walk to the root per node. */
function underJoints(nodes: NodeInfo, skeletons: BuiltSkeleton[]): Uint8Array {
  const under = new Uint8Array(nodes.parent.length);
  for (const i of nodes.order) {
    const p = nodes.parent[i];
    if (p !== -1 && (under[p] === 1 || skeletons.some((s) => s.nodeToJoint.has(p)))) under[i] = 1;
  }
  return under;
}

/** @experimental Builds one pack from GLB files, in a browser, a worker or Node (zorzajs/pack). */
export function buildPack(inputs: PackInput[], options: BuildOptions = {}): PackResult {
  // The three parts of a build in a row: everything up to the encode jobs, the encoding, and the pack from the blocks.
  // Each texture is decoded and encoded in turn, so only one texture's pixels are held at a time.
  const prepared = preparePack(inputs, options);
  const run = options.encode ?? encodeInThread;
  return finishPack(prepared, prepared.textures.map((_, k) => {
    const { jobs, layout } = textureJobs(prepared, k);
    return { layout, blocks: jobs.length === 0 ? [] : encodeTexture(prepared, k, jobs, run) };
  }));
}

/** A texture whose variants the packer makes, between the first part of a build and its encoding. */
export interface PreparedTexture {
  readonly plan: VariantPlan;
  /** The file of the model that first used its image, and the image's name: what a refusal names. */
  readonly file: string;
  readonly name: string;
}

/** The blocks of one prepared texture's jobs, in their order, with what variantJobs said they make. */
export interface EncodedTexture {
  readonly layout: VariantLayout;
  readonly blocks: readonly Uint8Array[];
}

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

/**
 * A build between its first part (preparePack) and its last (finishPack): every input read, every section but the
 * texture variants' added, and the variants each texture needs, planned and charged. Its textures' encode jobs come
 * from textureJobs. Internal to zorzajs/pack: a pack worker keeps it between the two parts. finishPack takes it once.
 */
export interface PreparedPack {
  readonly textures: readonly PreparedTexture[];
  readonly codecs: ResolvedCodecs;
  readonly finish: (encoded: readonly EncodedTexture[]) => PackResult;
}

/** The encode jobs of texture `k` of a prepared build, and what they make: its image decoded and cut into mip levels. */
export function textureJobs(prepared: PreparedPack, k: number): { jobs: EncodeJob[]; layout: VariantLayout } {
  const texture = prepared.textures[k];
  try {
    return variantJobs(texture.plan, prepared.codecs);
  } catch (e) {
    throw inImage(texture.file, texture.name, e);
  }
}

/** The blocks of texture `k`'s jobs, encoded by `run`; what it throws names the file and the image. */
export function encodeTexture(prepared: PreparedPack, k: number, jobs: readonly EncodeJob[], run: EncodeRunner): Uint8Array[] {
  const texture = prepared.textures[k];
  try {
    return run(jobs);
  } catch (e) {
    throw inImage(texture.file, texture.name, e);
  }
}

/** The last part of a build: the texture variants from their blocks (one entry per prepared texture), and the pack. */
export function finishPack(prepared: PreparedPack, encoded: readonly EncodedTexture[]): PackResult {
  return prepared.finish(encoded);
}

/** The variant given pre-encoded for `use` in `family`, if any. */
function givenFor<T extends { format: TocTextureVariant['format'] }>(given: readonly T[], family: BlockFamily, use: string): T | undefined {
  return given.find((v) => BLOCK_FORMAT_INFO[v.format].family === family && (BLOCK_FORMAT_INFO[v.format].uses as readonly string[]).includes(use));
}

/** A refusal while making the variants of image `name`, which names the file whose image it is. */
function inImage(file: string, name: string, e: unknown): GlbError {
  return e instanceof GlbError ? e : new GlbError(`${file}: image '${name}': ${e instanceof Error ? e.message : String(e)}`);
}

/**
 * The first part of a build: every input read and every section made, except the block-compressed variants, which are
 * planned and charged to their files' budgets. Refuses what buildPack refuses, in the same order.
 */
export function preparePack(inputs: PackInput[], options: BuildOptions = {}): PreparedPack {
  checkInputs(inputs);
  const unknownFamily = options.compress?.find((f) => !(TEXTURE_COMPRESSION_NAMES as readonly string[]).includes(f));
  if (unknownFamily !== undefined) throw new GlbError(`BuildOptions.compress has ${JSON.stringify(unknownFamily)}; it takes bc, astc and etc2`);
  if (options.astcBlock !== undefined && !isAstcBlock(options.astcBlock)) {
    throw new GlbError(`BuildOptions.astcBlock ${JSON.stringify(options.astcBlock)} is not an ASTC footprint: 4x4, 5x4, 5x5, 6x5, 6x6, 8x5, 8x6, 8x8, 10x5, 10x6, 10x8, 10x10, 12x10 or 12x12`);
  }
  const codecs = resolveCodecs(options.codecs);
  checkBudgetOption(options.budget);
  const warnings: string[] = [];
  const separator = ' in some primitives and ';
  // Remember only displayed warnings. An omitted message counts on each occurrence.
  const warned = new Set<string>();
  let unlisted = 0;
  const warn = (m: string): void => {
    if (warned.has(m)) return;
    if (warned.size === MAX_WARNINGS) {
      unlisted++;
      return;
    }
    warned.add(m);
    warnings.push(m);
  };
  const images = new ImageTable(codecs);
  // Sections get provisional indices here and are reordered before writing.
  const pending: PendingSection[] = [];
  let currentModel = 0;
  const addSection = (s: SectionInput): number => {
    const group = s.kind === 'image' || s.kind === 'clip' || s.kind === 'volume' ? s.kind : 'geometry';
    return pending.push({ input: s, model: currentModel, group, seq: pending.length }) - 1;
  };
  const imageSection: number[] = [];
  /** The model each image was first used by: where its variants load. */
  const imageModel: number[] = [];
  /** Per image, the variants given pre-encoded, with the input and file each came from. */
  const givenVariants: (Ktx2Texture & { where: string; file: string })[][] = [];
  const models: TocModel[] = [];
  const meshes: TocMesh[] = [];
  const materials: TocMaterial[] = [];
  /** Per pack material, what its build decided (texture placement). */
  const builtMaterials: BuiltMaterial[] = [];
  /** Per pack image that is an impostor atlas, its grid (its variants' mip chains keep tiles apart). */
  const impostorGrid = new Map<number, number>();
  const skeletons: TocSkeleton[] = [];
  const clips: TocClip[] = [];
  const densityVolumes: TocVolume[] = [];
  const assets: AssetStats[] = [];
  /**
   * Per model, its file as work after every input is read (texture variants) charges it: the budget alone, without the
   * JSON, buffers and decoded views the rest of the build no longer needs.
   */
  const modelFiles: Glb[] = [];

  function packInput(input: PackInput): void {
      // The input's own bytes: its GLB and the sidecar files it brings.
      const inputBytes = input.bytes.length + (input.volumes ?? []).reduce((n, v) => n + v.bytes.length, 0)
        + (input.textureVariants ?? []).reduce((n, v) => n + v.bytes.length, 0);
      const glb = parseGlb(input.bytes, input.file, { budget: budgetLimits(inputBytes, options.budget) });
      for (const w of glb.warnings) warn(w);
      const json = glb.json;
      const name = modelNameOf(json, input.file);
      if (models.some((m) => m.name === name)) throw new GlbError(`${input.file}: model name '${name}' is already used by another input`);
      const modelIndex = models.length;
      currentModel = modelIndex;
      modelFiles[modelIndex] = { file: glb.file, json: {}, buffers: [], warnings: [], budget: glb.budget };
      for (const volume of input.volumes ?? []) {
        const { name: id, width, height, depth } = volume;
        if (id.length === 0 || densityVolumes.some(v => v.name === id)) throw new GlbError(`${input.file}: volume name '${id}' must be nonempty and unique`);
        chargeVolume(glb, volume, `volume '${id}' (${volume.file})`);
        const payload = prepareVolumeSection(volume, codecs);
        const section = addSection(payload.section);
        densityVolumes.push({ name: id, model: modelIndex, section, width, height, depth, ...(payload.predictor === undefined ? {} : { predictor: payload.predictor }) });
      }
      const nodes = readNodes(glb);
      const nodeDefs: any[] = json.nodes ?? [];
      const meshDefs: any[] = json.meshes ?? [];

      // Skins in use, in skin-index order.
      const skinsUsed = new Set<number>();
      for (const i of nodes.order) {
        const n = nodeDefs[i];
        if (n.mesh === undefined) continue;
        if (!Number.isInteger(n.mesh) || n.mesh < 0 || n.mesh >= meshDefs.length) {
          throw new GlbError(`${input.file}: nodes[${i}] refers to missing mesh ${n.mesh}`);
        }
        if (n.skin !== undefined) {
          if (!Number.isInteger(n.skin) || n.skin < 0 || n.skin >= (json.skins ?? []).length) {
            throw new GlbError(`${input.file}: nodes[${i}] refers to missing skin ${n.skin}`);
          }
          skinsUsed.add(n.skin);
        }
      }
      const built = [...skinsUsed].sort((a, b) => a - b).map((s) => buildSkeleton(glb, s, nodes, warn));
      const underJoint = underJoints(nodes, built);
      const skinToLocal = new Map<number, number>();
      built.forEach((b, k) => skinToLocal.set(b.skin, k));

      // Rigid node animation: clips that move plain nodes with static meshes below them. Such a model
      // is packed as one skinned mesh on a skeleton made from those nodes (rigid.ts). A model without
      // any goes through none of this and is packed as it always was.
      const skinJoints = new Set<number>();
      for (const b of built) for (const node of b.nodeToJoint.keys()) skinJoints.add(node);
      const animatedNodes = findAnimatedNodes(glb, nodes, skinJoints);
      // Selected vertex attributes: names a mesh can have, each once (in any case), and of one size in every primitive
      // that has them, since meshes match attributes by name; a name no primitive has fails, as a missing node does.
      const attributes = input.attributes ?? [];
      attributes.forEach((name, k) => {
        const problem = vertexAttributeNameProblem(name);
        if (problem !== null) throw new GlbError(`${input.file}: attribute '${String(name)}' ${problem}`);
        if (attributes.findIndex((other) => other.toLowerCase() === name.toLowerCase()) !== k) {
          throw new GlbError(`${input.file}: attribute '${name}' is selected twice`);
        }
        const types = new Set<string>();
        for (const m of meshDefs) {
          for (const p of Array.isArray(m?.primitives) ? m.primitives : []) {
            const accessor = p?.attributes?.[`_${name}`];
            if (accessor !== undefined) types.add(String(json.accessors?.[accessor]?.type));
          }
        }
        if (types.size === 0) throw new GlbError(`${input.file}: attribute '${name}' is selected, but no primitive has a _${name} attribute`);
        if (types.size > 1) throw new GlbError(`${input.file}: attribute '${name}' is ${[...types].join(separator)} in others; a mesh attribute has one size`);
      });
      // Selected nodes (select.ts): joints of the skeleton made from the moving nodes, or of the model's skin.
      const selected = input.nodes && input.nodes.length > 0 ? resolveSelection(glb, nodes, input.nodes) : [];
      if (built.length > 0) {
        for (const node of selected) {
          if (!built[0].nodeToJoint.has(node)) {
            throw new GlbError(
              `${input.file}: node selection: node ${node} ('${selectedNodeName(glb, node)}') is not a joint of the model's ` +
                `${built.length > 1 ? 'first ' : ''}skin; in a model with a skin only that skin's joints can be selected`,
            );
          }
        }
      }
      let rigid: RigidSkeleton | null = null;
      const animate = animatedNodes.nodes.length > 0 && options.nodeAnimation !== false;
      if (animatedNodes.nodes.length > 0) {
        const count = animatedNodes.nodes.length;
        const some = animatedNodes.nodes.slice(0, 3).map((i) => `'${nodeDefs[i].name ?? i}'`).join(', ') + (count > 3 ? ', …' : '');
        if (options.nodeAnimation === false) {
          warn(`${input.file}: node animation is switched off: ${count} animated nodes (${some}) are packed at rest, as static geometry`);
        } else if (built.length > 0) {
          // One mesh cannot follow a skin and a second skeleton made from nodes, and a model lists one skeleton.
          throw new GlbError(
            `${input.file}: animates ${count} nodes that carry static meshes (${some}) in a model that also has a skin; ` +
              `rigid node animation and a skin in one model are not supported`,
          );
        }
      }
      if (built.length === 0 && (animate || selected.length > 0)) {
        rigid = buildRigidSkeleton(glb, nodes, animate ? animatedNodes : { nodes: [], rotating: animatedNodes.rotating }, warn, selected);
      }
      // Morph targets: every node whose mesh has them is a mesh of its own (its primitives share the node's
      // weights, which nothing else does), with the weights its clips animate on one of the model's skeletons.
      const morphTargets = new Map<number, number>();
      for (const i of nodes.order) {
        const n = nodeDefs[i];
        if (n.mesh === undefined) continue;
        const count = targetCountOf(input.file, meshDefs, n.mesh);
        if (count === 0) continue;
        // Each node of a morphed mesh carries a weight per target (defaults, ranges, its skeleton's weights), before any
        // vertex is read: a mesh of 65,535 targets placed by many nodes multiplies them.
        chargeBytes(glb, count * 64, `keeping ${count} morph weights for nodes[${i}]`);
        chargeSteps(glb, count, `keeping ${count} morph weights for nodes[${i}]`);
        morphTargets.set(i, count);
      }
      const weightKeys = scanWeightKeys(glb, morphTargets);

      // The skeletons the model is written with: its skins, or the one made from its animated nodes; and when
      // clips animate the weights of a mesh no skeleton moves, one that carries those weights only.
      const rigs: BuiltSkeleton[] = rigid ? [rigid] : [...built];
      if (rigs.length === 0 && [...weightKeys.keys()].some((i) => nodeDefs[i].skin === undefined)) rigs.push(weightsSkeleton());
      // Per morphed node: its default weights, and the skeleton (index into rigs) and first weight its clips drive.
      const morphOf = new Map<number, { defaults: number[]; names: string[] | null; rig: number; first: number }>();
      for (const [i, count] of morphTargets) {
        const n = nodeDefs[i];
        const mesh = meshDefs[n.mesh];
        const where = `node '${n.name ?? i}'`;
        const given = Array.isArray(n.weights) ? n.weights : Array.isArray(mesh.weights) ? mesh.weights : null;
        const defaults: number[] = [];
        for (let t = 0; t < count; t++) {
          const w = given?.[t];
          defaults.push(typeof w === 'number' && Number.isFinite(w) ? Math.fround(w) : 0);
        }
        if (given && given.length !== count) {
          warn(`${input.file}: ${where} gives ${given.length} morph weights for ${count} targets; ${given.length > count ? 'the extra ones are ignored' : 'the missing ones are 0'}`);
        }
        const names = mesh.extras?.targetNames;
        let rig = -1, first = 0;
        if (weightKeys.has(i)) {
          rig = n.skin !== undefined && !rigid ? (skinToLocal.get(n.skin) as number) : 0;
          const r = rigs[rig];
          r.morphWeights ??= [];
          r.weightsOf ??= new Map();
          first = r.morphWeights.length;
          r.morphWeights.push(...defaults);
          r.weightsOf.set(i, { first, count });
        }
        morphOf.set(i, {
          defaults,
          names: Array.isArray(names) && names.length === count && names.every((s) => typeof s === 'string') ? names : null,
          rig,
          first,
        });
      }

      // Materials, in order of first use.
      const imageIndex = new Map<number, number>();
      /** The model's points and lines, in node order (TocModel.lines). */
      const modelLines: SourceLines[] = [];
      type MaterialUse = { index: number; normalMapped: boolean };
      const materialMap = new Map<number, MaterialUse>();
      // Only volumes need separate parameter blocks when placements baked into geometry differ in scale.
      const volumes = new Map<number, Map<string, MaterialUse>>();
      const firstMaterial = materials.length;
      const imagesBefore = images.images.length;
      // KHR_animation_pointer tracks on texture transforms: the slots they move are known before the materials are built.
      const pointers = readPointerChannels(glb, warn);
      const animatedSlots = animatedSlotsOf(pointers);
      const materialOf = (gltfIndex: number, world: Mat4 | null): MaterialUse => {
        let m = materialMap.get(gltfIndex);
        if (!m) {
          const b = buildMaterial(glb, gltfIndex, modelIndex, images, imageIndex, warn, animatedSlots.get(gltfIndex) ?? null);
          m = { index: materials.length, normalMapped: b.normalMapped };
          materials.push(b.material);
          builtMaterials.push(b);
          materialMap.set(gltfIndex, m);
        }
        const b = builtMaterials[m.index], g = b.material.glass;
        if (!g || g.thicknessFactor === 0) return m;
        const scale: Vec3 = world ? [
          Math.hypot(world[0], world[1], world[2]), Math.hypot(world[4], world[5], world[6]), Math.hypot(world[8], world[9], world[10]),
        ] : [1, 1, 1];
        // Axis lengths of rotation-only transforms can differ from one by rounding.
        for (let k = 0; k < scale.length; k++) if (Math.abs(scale[k] - 1) < 1e-6) scale[k] = 1;
        const key = scale.join(',');
        let variants = volumes.get(gltfIndex);
        if (!variants) volumes.set(gltfIndex, variants = new Map());
        const found = variants.get(key);
        if (found) return found;
        const glass = { ...g };
        delete glass.thicknessScale;
        if (scale.some(x => x !== 1)) glass.thicknessScale = scale;
        if (variants.size === 0) {
          b.material.glass = glass;
        } else {
          m = { index: materials.length, normalMapped: b.normalMapped };
          const material = { ...b.material, glass };
          materials.push(material);
          builtMaterials.push({ ...b, material });
        }
        variants.set(key, m);
        return m;
      };

      // Primitive instances grouped by layout: key −1 static, else asset-local skeleton.
      const groups = new Map<number, PartInput[]>();
      // Nodes with morph targets, each a group of its own with the layout key it would have had.
      const morphGroups = new Map<number, { key: number; parts: PartInput[]; baseName: string }>();
      // Where geometry without a skin goes: the static group, or the one mesh of a rigidly animated model.
      const unskinnedKey = rigid ? 0 : -1;
      // EXT_mesh_gpu_instancing: nodes and instances expanded (never skinned, so all in that group), for the report.
      let instancedNodes = 0;
      let instanceCount = 0;
      let expandedVertices = 0;
      const customInstanceAttributes = new Set<string>();
      // The scene's plain placements, from the counts its JSON states, before any is extracted: each placement of a
      // triangle primitive is charged at least a part record and 96 bytes a vertex later on (its POSITION read, its
      // normals' work array, and the record the mesh builder keeps twice), so a scene its budget cannot pay is refused
      // now. Instanced nodes are weighed at their first instance.
      let placedBytes = 0, placedSteps = 0, placedVertices = 0;
      for (const i of nodes.order) {
        const n = nodeDefs[i];
        if (n.mesh === undefined || n.extensions?.[INSTANCING_EXTENSION] !== undefined) continue;
        for (const p of Array.isArray(meshDefs[n.mesh]?.primitives) ? meshDefs[n.mesh].primitives : []) {
          const count = json.accessors?.[p?.attributes?.POSITION]?.count;
          if (!TRIANGLE_MODES.includes(p?.mode ?? 4) || !Number.isSafeInteger(count) || count < 1) continue;
          placedBytes += PART_RECORD_BYTES + count * 96;
          placedSteps += 1 + count;
          placedVertices += count;
        }
        // Nodes that share a mesh bake it once each, as instances do (instancing.ts), under the same limit.
        if (placedVertices > MAX_EXPANDED_VERTICES) {
          throw new GlbError(`${input.file}: its nodes place meshes of over ${MAX_EXPANDED_VERTICES} vertices in all (reached at node '${n.name ?? i}'); the packer bakes every placement into the mesh`);
        }
      }
      refuseBeyond(glb, placedBytes, placedSteps, `placing the scene's meshes`);
      for (const i of nodes.order) {
        const n = nodeDefs[i];
        if (n.mesh === undefined) {
          if (n.extensions?.[INSTANCING_EXTENSION] !== undefined) {
            warn(`${input.file}: node '${n.name ?? i}' has ${INSTANCING_EXTENSION} but no mesh; ignored (the extension defines nothing for such a node)`);
          }
          continue;
        }
        const mesh = meshDefs[n.mesh];
        if (!Array.isArray(mesh?.primitives)) throw new GlbError(`${input.file}: meshes[${n.mesh}] has no primitives array`);
        const skinned = n.skin !== undefined;
        const key = skinned ? (skinToLocal.get(n.skin) as number) : unskinnedKey;
        if (!skinned && underJoint[i] === 1) {
          warn(`${input.file}: static mesh node '${n.name ?? i}' is parented to a joint; baked at its rest position (it will not follow animation)`);
        }
        const baseName = typeof n.name === 'string' && n.name ? n.name : typeof mesh.name === 'string' && mesh.name ? mesh.name : `node${i}`;
        // An instanced node is its mesh placed once per instance and not once more at the node itself
        // (instancing.ts); an ordinary node is the same loop with its one placement.
        const instances = readNodeInstances(glb, i, nodes.world[i] as Mat4);
        const placements = instances ? instances.count : 1;
        if (instances) {
          if (rigid && (rigid.animated[i] || rigid.selected[i])) {
            const how = rigid.animated[i] ? 'animated' : 'selected';
            throw new GlbError(
              `${input.file}: node '${n.name ?? i}' is ${how} and uses ${INSTANCING_EXTENSION}; ${how === 'animated' ? 'an animated' : 'a selected'} node that is itself instanced is not supported ` +
                `(instanced nodes below ${how === 'animated' ? 'an animated' : 'a selected'} node are)`,
            );
          }
          instancedNodes++;
          instanceCount += placements;
          for (const name of instances.custom) customInstanceAttributes.add(name);
        }
        // In a rigidly animated model every placement is baked at the rest pose like static geometry and
        // then follows one joint: that of the node's nearest animated ancestor (or the node itself), else the root.
        const joint = rigid ? rigid.follows[i] : -1;
        for (let k = 0; k < placements; k++) {
          const world = instances ? instances.world(k) : skinned ? null : nodes.world[i];
          let extracted = 0, lined = 0;
          // Each placement of each primitive is a part of its own (records and names), extracted anew.
          const used = { bytes: glb.budget.bytes, steps: glb.budget.steps }, placed: PartInput[] = [];
          chargeBytes(glb, mesh.primitives.length * PART_RECORD_BYTES, `placement ${k} of nodes[${i}] ('${baseName}')`);
          chargeSteps(glb, mesh.primitives.length, `placement ${k} of nodes[${i}] ('${baseName}')`);
          for (let p = 0; p < mesh.primitives.length; p++) {
            // Warnings name the node, not the instance: one line for a problem every instance shares.
            const primName = mesh.primitives.length > 1 ? `${baseName}#${p}` : baseName;
            // Points and lines (modes 0 to 3) are sets of their own (lines.ts), baked at the node's rest placement.
            if (LINE_MODES.includes(mesh.primitives[p]?.mode)) {
              const lineName = instances ? (mesh.primitives.length > 1 ? `${baseName}[${k}]#${p}` : `${baseName}[${k}]`) : primName;
              const set = extractLines(glb, n.mesh, p, lineName, world ?? (nodes.world[i] as Mat4), warn);
              if (set !== null && instances && k === 0) {
                // Instanced points and lines are baked once per instance, and held to the same limit as triangles.
                expandedVertices += (set.positions.length / 3) * placements;
                if (expandedVertices > MAX_EXPANDED_VERTICES) {
                  throw new GlbError(
                    `${input.file}: ${INSTANCING_EXTENSION} expands to over ${MAX_EXPANDED_VERTICES} vertices ` +
                      `(reached at node '${n.name ?? i}' with ${placements} instances); the packer bakes every instance into the mesh`,
                  );
                }
              }
              if (set !== null) {
                if (skinned || joint >= 0) warn(`${input.file}: points or lines '${lineName}' are drawn at rest; they do not follow ${skinned ? 'the skin' : 'the animated nodes'}`);
                modelLines.push(set);
                lined++;
              }
              continue;
            }
            const prim = extractPrimitive(glb, n.mesh, p, primName, {
              world,
              jointRemap: skinned ? built[key].slotToJoint : null,
              warn,
              ...(attributes.length > 0 ? { attributes } : {}),
            });
            if (!prim) continue;
            extracted++;
            if (instances) {
              // Each instance is its own part, named like the node it stands for, so a game can hide one
              // and the split into uint16 meshes can fall between two instances.
              prim.name = mesh.primitives.length > 1 ? `${baseName}[${k}]#${p}` : `${baseName}[${k}]`;
              if (k === 0) {
                expandedVertices += prim.streams.count * placements;
                if (expandedVertices > MAX_EXPANDED_VERTICES) {
                  throw new GlbError(
                    `${input.file}: ${INSTANCING_EXTENSION} expands to over ${MAX_EXPANDED_VERTICES} vertices ` +
                      `(reached at node '${n.name ?? i}' with ${placements} instances); the packer bakes every instance into the mesh`,
                  );
                }
              }
            }
            if (joint >= 0) {
              chargeBytes(glb, prim.streams.count * 8, `binding part '${primName}' to its joint`);
              bindToJoint(prim.streams, joint);
            }
            const m = materialOf(prim.material, world);
            // The share of the material's texture placement that only the UVs can carry (uv.ts).
            const bake = materials[m.index].uvBake;
            if (materials[m.index].secondaryUv) {
              const set = bake?.texCoord === 1 ? 0 : 1;
              const alternate = set === 1 ? prim.streams.uv1 : prim.streams.uv0;
              if (!alternate) warn(`${input.file}: part '${primName}' has no TEXCOORD_${set} for the material's second UV set; it samples a single texel`);
              if (!alternate) chargeBytes(glb, prim.streams.count * 8, `part '${primName}' second UV set`);
              prim.streams.secondaryUv = alternate ?? new Float32Array(prim.streams.count * 2);
            }
            if (bake && !bakeUv(prim.streams, bake)) {
              warn(
                `${input.file}: part '${primName}' has no TEXCOORD_${bake.texCoord}, which the textures of material ` +
                  `'${materials[m.index].name}' are placed with; they show a single texel on it`,
              );
            }
            // three.js and Babylon.js light a normal map with the file's tangents as given, whatever its
            // transform; the shader's turn for a normal map placed on its own applies to them as well.
            if (k === 0 && prim.streams.tangent && normalFrameTurns(builtMaterials[m.index].uv)) {
              warn(
                `${input.file}: part '${primName}' has tangents from the file, and material '${materials[m.index].name}' ` +
                  `places its normal map turned against its other textures: the shader turns those tangents with it, ` +
                  `which three.js and Babylon.js do not`,
              );
            }
            const part: PartInput = { prim, material: m.index, normalMapped: m.normalMapped, instanced: instances !== null, moving: joint > 0 };
            placed.push(part);
            if (morphTargets.has(i)) {
              const g = morphGroups.get(i) ?? { key, parts: [] as PartInput[], baseName };
              g.parts.push(part);
              morphGroups.set(i, g);
            } else {
              const list = groups.get(key) ?? [];
              list.push(part);
              groups.set(key, list);
            }
          }
          // Whether a primitive can be used does not depend on where it is placed: a mesh that gives
          // nothing for one instance gives nothing for the rest, however many the file claims.
          if (extracted === 0 && lined === 0) break;
          if (k === 0 && placements > 1) {
            // Every other instance costs what the first did, and its parts what the mesh builder charges for them: an
            // instance count with no bytes behind it is refused here, not after the instances are extracted.
            const mesh0 = meshCost(placed);
            refuseBeyond(glb, (glb.budget.bytes - used.bytes + mesh0.bytes) * (placements - 1), (glb.budget.steps - used.steps + mesh0.steps) * (placements - 1),
              `expanding ${placements} instances of nodes[${i}] ('${baseName}') (${INSTANCING_EXTENSION})`);
          }
        }
      }
      if (customInstanceAttributes.size > 0) {
        warn(
          `${input.file}: ${INSTANCING_EXTENSION} per-instance attributes ${[...customInstanceAttributes].join(', ')} are ignored ` +
            `(only TRANSLATION, ROTATION and SCALE are baked)`,
        );
      }

      // Meshes (their sections come first in the file so geometry streams before textures).
      const skeletonBase = skeletons.length;
      const stats: AssetStats = {
        name, source: input.file, meshes: [], materials: materials.length - firstMaterial, joints: 0, clips: [],
        nodeAnimation: rigid ? { animatedNodes: rigid.animatedCount, staticNodes: rigid.staticCount } : null,
        selectedNodes: selected.map((node) => selectedNodeName(glb, node)),
        textureTransforms: { baked: 0, folded: 0, shader: 0, refused: 0, worstTexels: 0, worstMaterial: '' },
      };
      // Per pack material sampled through a transform: its worst uv0 error in texels, and that texture's without the transform.
      const placedErrors = new Map<number, { texels: number; plain: number; slot: string }>();
      for (let i = firstMaterial; i < materials.length; i++) {
        const uv = builtMaterials[i].uv, tt = stats.textureTransforms;
        if (materials[i].uvBake) tt.baked++;
        if (uv.fold) tt.folded++;
        if (uv.secondary.length > 0 || uv.residual.normal || uv.residual.orm || uv.residual.emissive || uv.residual.transmission || uv.residual.thickness) tt.shader++;
        if (uv.notes.length > 0) tt.refused++;
      }
      const meshIndices: number[] = [];
      // Skinned GPU meshes, for the bounds over the clips' poses once the clips are built.
      const skinnedChunks: { mesh: number; rig: number; stats: number; chunk: SkinnedChunk }[] = [];
      const keys = [...groups.keys()].sort((a, b) => a - b);
      const boundsMin: Vec3 = [Infinity, Infinity, Infinity];
      const boundsMax: Vec3 = [-Infinity, -Infinity, -Infinity];
      // The groups in the order their meshes are written: by layout key, then one per morphed node in node order. Each
      // splits by vertex attributes (PackInput.attributes): the parts without any first, under the group's own name, then
      // a mesh per set of attributes, named after them.
      const bySignature = (parts: PartInput[]): [string, PartInput[]][] => {
        const out = new Map<string, PartInput[]>();
        for (const part of parts) {
          const signature = customSignature(part.prim.streams.custom);
          const list = out.get(signature) ?? [];
          list.push(part);
          out.set(signature, list);
        }
        return [...out].sort((a, b) => (a[0] === '' ? -1 : 0) - (b[0] === '' ? -1 : 0));
      };
      const suffixOf = (signature: string): string => signature === '' ? '' : `@${signature.split(',').map((e) => e.split(':')[0]).join('+')}`;
      const split = keys.map((key) => bySignature(groups.get(key) as PartInput[]));
      const splitMorph = [...morphGroups].map(([node, g]) => [node, g, bySignature(g.parts)] as const);
      const groupCount = split.reduce((n, l) => n + l.length, 0) + splitMorph.reduce((n, [, , l]) => n + l.length, 0);
      const plan: { key: number; meshName: string; parts: PartInput[]; node: number }[] = [];
      keys.forEach((key, k) => {
        for (const [signature, parts] of split[k]) {
          const base = groupCount === 1 ? name : key < 0 ? `${name}#static` : `${name}#${rigs[key].name}`;
          plan.push({ key, meshName: groupCount === 1 ? base : `${base}${suffixOf(signature)}`, parts, node: -1 });
        }
      });
      // Names taken so far, in a set: a model can have a morphed node per node of the file.
      const planned = new Set(plan.map((p) => p.meshName));
      for (const [node, g, list] of splitMorph) {
        for (const [signature, parts] of list) {
          let meshName = groupCount === 1 ? name : `${name}#morph:${g.baseName}${suffixOf(signature)}`;
          if (planned.has(meshName)) meshName = `${meshName}#${node}`;
          planned.add(meshName);
          plan.push({ key: g.key, meshName, parts, node });
        }
      }
      for (const { key, meshName, parts, node } of plan) {
        const layout: VertexLayoutName = key < 0 ? 'static' : 'skinned';
        const mo = node >= 0 ? (morphOf.get(node) as NonNullable<ReturnType<typeof morphOf.get>>) : null;
        chargeMesh(glb, parts, `building mesh '${meshName}'`);
        const mesh = buildMesh(layout, parts, (m) => warn(`${input.file}: mesh '${meshName}': ${m}`), mo ? { weightRanges: weightRangesOf(mo.defaults, weightKeys.get(node)) } : {});
        if (!mesh) {
          warn(`${input.file}: mesh '${meshName}' has no triangles left; skipped`);
          continue;
        }
        const chunkNames = mesh.chunks.length === 1 ? [meshName] : mesh.chunks.map((_, k) => `${meshName}/${k}`);
        // uv0 error in texels, worst texture: see MeshStatsEntry.uv0ErrorTexels.
        let texelError = 0;
        const uvError = mesh.stats.errors;
        const formats: string[] = [];
        let submeshCount = 0;
        mesh.chunks.forEach((chunk, k) => {
          const chunkName = chunkNames[k];
          const vertices = addSection({ name: `mesh/${chunkName}/vertices`, kind: 'vertices', bytes: chunk.vertexBytes, compressible: true });
          const secondaryUv = chunk.secondaryUv ? addSection({
            name: `mesh/${chunkName}/secondary-uv`, kind: 'vertices', bytes: chunk.secondaryUv, compressible: true,
          }) : undefined;
          const attributeSections = mesh.attributes.map((a, j) => ({
            name: a.name, size: a.size,
            section: addSection({ name: `mesh/${chunkName}/attribute/${a.name}`, kind: 'vertices', bytes: chunk.attributes[j], compressible: true }),
          }));
          const indices = addSection({ name: `mesh/${chunkName}/indices`, kind: 'indices', bytes: chunk.indexBytes, compressible: true });
          const morphSection = chunk.morphBytes ? addSection({ name: `mesh/${chunkName}/morph`, kind: 'morph', bytes: chunk.morphBytes, compressible: true }) : -1;
          meshIndices.push(meshes.length);
          if (key >= 0) {
            skinnedChunks.push({
              mesh: meshes.length, rig: key, stats: stats.meshes.length,
              chunk: {
                vertexBytes: chunk.vertexBytes, vertexCount: chunk.vertexCount, vertexStride: mesh.vertexStride, ranges: mesh.ranges,
                morphExtents: chunk.morphExtents,
              },
            });
          }
          meshes.push({
            name: chunkName,
            model: modelIndex,
            layout,
            vertexStride: mesh.vertexStride,
            vertexCount: chunk.vertexCount,
            vertices,
            ...(secondaryUv === undefined ? {} : { secondaryUv }),
            // Only on a mesh with attributes, so other packs keep their bytes.
            ...(attributeSections.length > 0 ? { attributes: attributeSections } : {}),
            indices,
            indexFormat: chunk.indexFormat,
            indexCount: chunk.indexCount,
            positionOffset: mesh.ranges.positionOffset,
            positionScale: mesh.ranges.positionScale,
            uv0Offset: mesh.ranges.uv0Offset,
            uv0Scale: mesh.ranges.uv0Scale,
            hasUv0: mesh.hasUv0,
            hasUv1: mesh.hasUv1,
            // Only when present, so a pack without vertex colours keeps its bytes.
            ...(mesh.hasColor ? { vertexColors: true } : {}),
            boundsMin: chunk.boundsMin,
            boundsMax: chunk.boundsMax,
            submeshes: chunk.submeshes,
            parts: chunk.parts,
            skeleton: key < 0 ? -1 : skeletonBase + key,
            // Only on a mesh with morph targets, so other packs keep their bytes.
            ...(mo && mesh.morph ? {
              morph: {
                targets: mesh.morph.targets,
                section: morphSection,
                attributes: mesh.morph.attributes,
                scales: mesh.morph.scales,
                weights: mo.defaults,
                ...(mo.names ? { names: mo.names } : {}),
                skeleton: mo.rig < 0 ? -1 : skeletonBase + mo.rig,
                firstWeight: mo.first,
              },
            } : {}),
          });
          // The model's box is the rest pose's: a game stands the model with it.
          for (let c = 0; c < 3; c++) {
            boundsMin[c] = Math.min(boundsMin[c], chunk.restMin[c]);
            boundsMax[c] = Math.max(boundsMax[c], chunk.restMax[c]);
          }
          for (const sm of chunk.submeshes) {
            const mat = materials[sm.material];
            const total = builtMaterials[sm.material].uv.total;
            const set = mat.uvBake ? mat.uvBake.texCoord : 0;
            // Each texture with the map from the stored uv0 to the UV it is sampled with (occlusion shares the ORM slot's).
            const refs = [
              [mat.baseColorTexture, total.baseColor, 'baseColorTexture'], [mat.normalTexture, total.normal, 'normalTexture'],
              [mat.emissiveTexture, total.emissive, 'emissiveTexture'], [mat.occlusion, total.orm, 'occlusionTexture'],
              [mat.roughness, total.orm, 'metallicRoughnessTexture'],
              [mat.specular?.texture ?? null, total.specular, 'specularTexture'],
              [mat.specular?.colorTexture ?? null, total.specularColor, 'specularColorTexture'],
              [mat.glass?.transmissionTexture ?? null, total.transmission, 'transmissionTexture'],
              [mat.glass?.thicknessTexture ?? null, total.thickness, 'thicknessTexture'],
              [mat.clearcoat?.texture ?? null, total.clearcoat, 'clearcoatTexture'],
              [mat.clearcoat?.roughnessTexture ?? null, total.clearcoatRoughness, 'clearcoatRoughnessTexture'],
              [mat.clearcoat?.normalTexture ?? null, total.clearcoatNormal, 'clearcoatNormalTexture'],
            ] as const;
            for (const [ref, map, slot] of refs) {
              if (!ref || ref.texCoord !== set) continue;
              const img = images.images[ref.texture];
              const plain = uvError.uv0 * Math.max(img.width, img.height);
              if (!map || isIdentityUv(map)) {
                texelError = Math.max(texelError, plain);
              } else {
                const [eu, ev] = uvError.uv0Axis;
                const texels = Math.max(
                  (Math.abs(map[0]) * eu + Math.abs(map[1]) * ev) * img.width,
                  (Math.abs(map[2]) * eu + Math.abs(map[3]) * ev) * img.height,
                );
                texelError = Math.max(texelError, texels);
                const e = placedErrors.get(sm.material);
                if (!e || texels > e.texels) placedErrors.set(sm.material, { texels, plain, slot });
              }
            }
          }
          formats.push(chunk.indexFormat);
          submeshCount += chunk.submeshes.length;
        });
        stats.meshes.push({
          ...mesh.stats,
          name: meshName,
          layout,
          chunks: mesh.chunks.length,
          indexFormats: formats,
          submeshes: submeshCount,
          hasUv1: mesh.hasUv1,
          hasColor: mesh.hasColor,
          uv0ErrorTexels: texelError,
          instancedNodes: key === unskinnedKey && node < 0 ? instancedNodes : 0,
          instances: key === unskinnedKey && node < 0 ? instanceCount : 0,
          rawBytes: mesh.chunks.reduce((n, c) => n + c.vertexBytes.length + c.indexBytes.length, 0),
          poseBounds: null,
        });
      }
      // The 16-bit uv0 grid spans the mesh's UV range, and a texture tiled N times sees N times its error.
      // Half a texel is where a vertex can land on the neighbouring texel: past it, and only where the
      // transform is what took it there, the packer says so.
      for (const [index, e] of placedErrors) {
        const tt = stats.textureTransforms;
        if (e.texels > tt.worstTexels) { tt.worstTexels = e.texels; tt.worstMaterial = materials[index].name; }
        if (e.texels > UV_TEXEL_LIMIT && e.texels > e.plain) {
          warn(
            `${input.file}: material '${materials[index].name}': its texture transform puts the uv0 quantisation error at ` +
              `${e.texels.toFixed(2)} texel of its ${e.slot} (${e.plain.toFixed(2)} without the transform); the 16-bit uv0 grid ` +
              `spans the mesh's UV range, so a texture tiled N times sees N times its error`,
          );
        }
      }

      // Skeletons.
      for (const b of rigs) {
        const section = addSection({
          name: `skeleton/${name}/${b.name}`,
          kind: 'skeleton',
          bytes: new Uint8Array(b.data.buffer, b.data.byteOffset, b.data.byteLength),
          compressible: true,
        });
        skeletons.push({
          name: b.name, model: modelIndex, jointCount: b.jointCount, names: b.names, parents: b.parents, section,
          // Only when its clips animate morph weights, so other packs keep their bytes.
          ...(b.morphWeights && b.morphWeights.length > 0 ? { morphWeights: b.morphWeights } : {}),
        });
      }

      // The impostor, from the parts as packed (model space, UVs as the reader places them), before this input's images
      // get their sections: its two atlases are images of the model like any other.
      let impostor: TocImpostor | undefined;
      if (input.impostor !== undefined) {
        const { grid, tile } = input.impostor, kind = input.impostor.kind ?? 'sphere';
        const parts: ImpostorPart[] = [];
        let skipped = 0;
        for (const { key, parts: group } of plan) {
          // Skinned geometry is in its mesh's space at bind; static and rigid geometry is in the model's.
          if (key >= 0 && rigid === null) { skipped += group.length; continue; }
          for (const part of group) parts.push(impostorPart(part, materials[part.material], builtMaterials[part.material].uv.fold, images, warn, input.file, codecs, glb));
        }
        if (skipped > 0) warn(`${input.file}: the impostor leaves out ${skipped} skinned part${skipped === 1 ? '' : 's'}`);
        if (parts.length === 0) throw new GlbError(`${input.file}: impostor: the model has no static geometry to bake`);
        chargeImpostor(glb, grid, tile, parts, `impostor ${grid}x${tile}`);
        let baked: ReturnType<typeof bakeImpostor>;
        try {
          baked = bakeImpostor(parts, { grid, tile, kind });
        } catch (e) {
          // Its checks of the option and of the geometry do not know the input's file.
          throw e instanceof GlbError ? new GlbError(`${input.file}: ${e.message}`) : e;
        }
        const add = (rgba: Uint8Array, suffix: string, usage: 'impostorColor' | 'impostorNormal'): number => {
          const index = images.add(encodeRgbaPng(baked.size, baked.size, rgba, codecs.deflateRaw), `${name}#${suffix}`, 'image/png', input.file, warn);
          images.use(index, usage);
          impostorGrid.set(index, grid);
          return index;
        };
        impostor = {
          kind, grid, tile, color: add(baked.color, 'impostor-color', 'impostorColor'), normal: add(baked.normal, 'impostor-normal', 'impostorNormal'),
          center: baked.center, radius: baked.radius,
        };
      }

      // Images first used by this input.
      for (let i = imagesBefore; i < images.images.length; i++) {
        const img = images.images[i];
        imageSection[i] = addSection({ name: `image/${name}/${img.name}`, kind: 'image', bytes: img.bytes, compressible: false });
        imageModel[i] = modelIndex;
      }

      // Pre-encoded variants of its images; whether each serves its image's uses is known once every input is read.
      const gltfImages: any[] = glb.json.images ?? [];
      for (const v of input.textureVariants ?? []) {
        const where = `${input.file}: texture variant ${v.file}`;
        const nameOf = (i: number): string => (typeof gltfImages[i]?.name === 'string' && gltfImages[i].name ? gltfImages[i].name : `image${i}`);
        let gi: number;
        if (typeof v.image === 'number') {
          if (!Number.isInteger(v.image) || v.image < 0 || v.image >= gltfImages.length) {
            throw new GlbError(`${where}: no image #${v.image} (the file has ${gltfImages.length})`);
          }
          gi = v.image;
        } else {
          const named = gltfImages.flatMap((_, i) => (nameOf(i) === v.image ? [i] : []));
          if (named.length === 0) throw new GlbError(`${where}: no image is named '${v.image}'`);
          if (named.length > 1) throw new GlbError(`${where}: images ${named.map((i) => `#${i}`).join(', ')} are all named '${v.image}'; give one by its #index`);
          gi = named[0];
        }
        const ti = imageIndex.get(gi);
        if (ti === undefined) throw new GlbError(`${where}: image '${nameOf(gi)}' is not sampled by any material packed from this file`);
        let k: Ktx2Texture;
        try {
          k = readKtx2(v.bytes, v.file, codecs, (size) => chargeBytes(glb, size, `texture variant ${v.file}`));
        } catch (e) {
          throw new GlbError(`${input.file}: texture variant ${(e as Error).message}`);
        }
        (givenVariants[ti] ??= []).push({ ...k, where, file: v.file });
      }

      // Clips. Material channels name the model's materials by their place in its list (TocModel.materials).
      const materialIndices = Array.from({ length: materials.length - firstMaterial }, (_, i) => firstMaterial + i);
      const materialChannels = pointers.map((list, a): MaterialChannels | null => {
        if (list.length === 0) return null;
        const out: MaterialChannels = { targets: [], channels: [] };
        // Target of each material and slot, found in a map: an animation can move every material of the file.
        const targetOf = new Map<string, number>();
        for (const c of list) {
          const built = materialMap.get(c.material);
          if (built === undefined) {
            warn(`${input.file}: animations[${a}] moves a texture transform of material ${c.material}, which no part of the model is drawn with; left out`);
            continue;
          }
          const glass = materials[built.index].glass;
          if ((c.slot === 'transmission' && !glass?.transmissionTexture) || (c.slot === 'thickness' && !glass?.thicknessTexture)) {
            warn(`${input.file}: animations[${a}] moves ${c.slot} of material ${c.material}, which has no active glass texture; left out`);
            continue;
          }
          for (const variant of volumes.get(c.material)?.values() ?? [built]) {
            const local = variant.index - firstMaterial;
            let target = targetOf.get(`${local} ${c.slot}`) ?? -1;
            if (target < 0) targetOf.set(`${local} ${c.slot}`, (target = out.targets.push({ material: local, slot: c.slot }) - 1));
            out.channels.push({ target, path: c.path, interpolation: c.interpolation, input: c.input, output: c.output });
          }
        }
        return out;
      });
      // With node animation off, a skeleton made only for selected nodes takes no node channels: what clips move stays
      // at rest, selected nodes included (the game poses those), as without a selection.
      const clipRigs = rigid && options.nodeAnimation === false ? rigs.map((r) => (r === rigid ? { ...r, nodeToJoint: new Map<number, number>() } : r)) : rigs;
      const builtClips = buildClips(glb, clipRigs, warn, { materials: materialChannels });
      const clipIndices: number[] = [];
      for (const c of builtClips) {
        const section = addSection({ name: `clip/${name}/${c.name}`, kind: 'clip', bytes: c.data, compressible: true });
        clipIndices.push(clips.length);
        clips.push({
          name: c.name,
          model: modelIndex,
          skeleton: c.skeleton < 0 ? -1 : skeletonBase + c.skeleton,
          duration: c.duration,
          encoding: c.encoding,
          section,
          channelCount: c.channelCount,
          trackCount: c.trackCount,
          ...(c.targets ? { targets: c.targets } : {}),
        });
        stats.clips.push({ name: c.name, channels: c.channelCount, tracks: c.trackCount, keys: c.keyCount, duration: c.duration });
      }
      stats.joints = rigs.reduce((n, b) => n + b.jointCount, 0);

      // Bounds that hold while the clips play: a skinned mesh is culled with one sphere fixed at load,
      // and its bind pose says nothing about a raised arm (pose-bounds.ts). Only meshes whose skeleton
      // has clips are touched; the model's bounds stay those of the rest pose, which place it.
      for (let k = 0; k < rigs.length; k++) {
        const rigClips = builtClips.filter((c) => c.skeleton === k);
        const rigChunks = skinnedChunks.filter((c) => c.rig === k);
        if (rigClips.length === 0 || rigChunks.length === 0) continue;
        chargePoses(glb, rigClips, rigs[k].jointCount, rigChunks.length, `sampling the clips of skeleton '${rigs[k].name}'`);
        const posed = poseBounds(rigs[k], rigClips, rigChunks.map((c) => c.chunk));
        rigChunks.forEach((c, i) => {
          const toc = meshes[c.mesh];
          // What the reader culls with: the dequantisation box, grown by the mesh's bounds where they leave it.
          const boxMax = toc.positionOffset.map((v, a) => v + toc.positionScale[a]);
          const rest = cullRadiusOf(toc.positionOffset, boxMax);
          toc.boundsMin = toc.boundsMin.map((v, a) => Math.min(v, posed.bounds[i].min[a])) as Vec3;
          toc.boundsMax = toc.boundsMax.map((v, a) => Math.max(v, posed.bounds[i].max[a])) as Vec3;
          const now = cullRadiusOf(toc.boundsMin.map((v, a) => Math.min(v, toc.positionOffset[a])), toc.boundsMax.map((v, a) => Math.max(v, boxMax[a])));
          const entry = stats.meshes[c.stats];
          entry.poseBounds ??= { poses: posed.poses, clips: rigClips.length, margin: posed.margin, cullRadius: [] };
          entry.poseBounds.cullRadius.push({ rest, posed: now });
        });
      }

      // Points and lines: a section of positions, of colours if any, of indices if any, per set.
      const lines: TocLines[] = modelLines.map((l) => {
        const vertexCount = l.positions.length / 3, min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
        for (let v = 0; v < vertexCount; v++) {
          for (let c = 0; c < 3; c++) {
            min[c] = Math.min(min[c], l.positions[v * 3 + c]);
            max[c] = Math.max(max[c], l.positions[v * 3 + c]);
          }
        }
        const bytes = (a: Float32Array | Uint32Array): Uint8Array => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
        return {
          name: l.name, kind: l.kind, vertexCount,
          positions: addSection({ name: `lines/${name}/${l.name}/positions`, kind: 'vertices', bytes: bytes(l.positions), compressible: true }),
          colors: l.colors === null ? -1 : addSection({ name: `lines/${name}/${l.name}/colors`, kind: 'vertices', bytes: bytes(l.colors), compressible: true }),
          indices: l.indices === null ? -1 : addSection({ name: `lines/${name}/${l.name}/indices`, kind: 'indices', bytes: bytes(l.indices), compressible: true }),
          indexCount: l.indices === null ? 0 : l.indices.length,
          boundsMin: min, boundsMax: max,
        };
      });
      if (meshIndices.length === 0 && lines.length === 0) warn(`${input.file}: no drawable geometry`);
      // The model's box at rest takes in its points and lines too (only when it has some, so other packs keep their bytes).
      let modelMin: Vec3 = meshIndices.length ? boundsMin : [0, 0, 0], modelMax: Vec3 = meshIndices.length ? boundsMax : [0, 0, 0];
      if (lines.length > 0) {
        const seed = meshIndices.length > 0;
        modelMin = [0, 1, 2].map((c) => Math.min(seed ? modelMin[c] : Infinity, ...lines.map((l) => l.boundsMin[c]))) as Vec3;
        modelMax = [0, 1, 2].map((c) => Math.max(seed ? modelMax[c] : -Infinity, ...lines.map((l) => l.boundsMax[c]))) as Vec3;
      }
      // A position or node transform past float32's range leaves the box infinite, which no TOC holds.
      if (![...modelMin, ...modelMax].every(Number.isFinite)) {
        throw new GlbError(`${input.file}: the model's bounds are not finite numbers; a node transform or a position is past the range of float32`);
      }
      models.push({
        name,
        source: input.file,
        meshes: meshIndices,
        materials: materialIndices,
        skeleton: rigs.length > 0 ? skeletonBase : -1,
        clips: clipIndices,
        boundsMin: modelMin,
        boundsMax: modelMax,
        ...(lines.length > 0 ? { lines } : {}),
        // Only with a selection, so other packs keep their bytes.
        ...(selected.length > 0 ? {
          nodes: selected.map((node) => ({
            name: selectedNodeName(glb, node),
            source: node,
            joint: (rigid ? rigid.nodeToJoint.get(node) : built[0].nodeToJoint.get(node)) as number,
          })),
        } : {}),
        // Only when asked for, so other packs keep their bytes.
        ...(impostor ? { impostor } : {}),
      });
      if (built.length > 1) warn(`${input.file}: has ${built.length} skins; the model lists only the first as its skeleton`);
      assets.push(stats);
  }

  for (const input of inputs) {
    try {
      packInput(input);
    } catch (e) {
      if (e instanceof GlbError) throw e;
      // Malformed JSON shapes (null entries, wrong types) surface as TypeErrors; name the file.
      throw new GlbError(`${input.file}: malformed glTF (${e instanceof Error ? e.message : String(e)})`);
    }
  }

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
  if (families.length > 0 || givenVariants.length > 0) {
    for (let i = 0; i < images.images.length; i++) {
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

  const finish = (encoded: readonly EncodedTexture[]): PackResult => {
    const variantSections: { format: TocTextureVariant['format']; seq: number; width: number; height: number; levels: { offset: number; length: number }[] }[][] = [];
    const dropped = new Set<number>();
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
      currentModel = imageModel[i];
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
    const textures = images.images.map((img, i) => textureEntry(
      img,
      dropped.has(imageSection[i]) ? -1 : finalIndex[imageSection[i]],
      (variantSections[i] ?? []).map((v) => ({ format: v.format, section: finalIndex[v.seq], width: v.width, height: v.height, levels: v.levels })),
    ));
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
    }, codecs));
    return {
      bytes: written.bytes,
      toc: written.toc,
      warnings,
      stats: {
        assets,
        textureVariants,
        sections: written.sections.map((s) => ({ name: s.name, kind: s.kind, rawLength: s.rawLength, length: s.length, codec: s.codec })),
        tocLength: written.tocLength,
        totalBytes: written.bytes.length,
      },
    };
  };
  return { textures: toEncode, codecs, finish };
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

/** The alpha an impostor is drawn alpha-tested at: its colour atlas's mips keep the coverage at it. */
const IMPOSTOR_CUTOFF = 0.5;

/** Base colour pixels of pack images, decoded once per image (PNG only; the packer reads no other format). */
const decodedImages = new WeakMap<object, { width: number; height: number; rgba: Uint8Array } | null>();

/**
 * One packed part as the impostor bake reads it: positions, normals, uv0 as the reader places it (what the packer
 * baked, then the material's fold), vertex colour, and its material with the base colour pixels.
 */
function impostorPart(
  part: PartInput, material: TocMaterial, fold: readonly number[] | null, images: ImageTable, warn: (m: string) => void, file: string,
  codecs: ResolvedCodecs, glb: Glb,
): ImpostorPart {
  const s = part.prim.streams;
  let uvs: Float32Array | null = s.uv0;
  if (uvs !== null && fold !== null) {
    uvs = uvs.slice();
    for (let v = 0; v < uvs.length; v += 2) { uvs[v] = uvs[v] * fold[0] + fold[2]; uvs[v + 1] = uvs[v + 1] * fold[1] + fold[3]; }
  }
  let texture: ImpostorPart['material']['baseColorTexture'] = null;
  const ref = material.baseColorTexture;
  if (ref !== null) {
    const img = images.images[ref.texture];
    if (!decodedImages.has(img)) {
      let pixels: { width: number; height: number; rgba: Uint8Array } | null = null;
      if (img.mimeType === 'image/png') {
        chargeDecode(glb, img.width, img.height, `the impostor's decode of image '${img.name}'`);
        try { pixels = decodePngPixels(img.bytes, codecs.inflate); } catch (e) { warn(`${file}: impostor: image '${img.name}' could not be decoded (${(e as Error).message}); baked with its material's factor`); }
      } else {
        warn(`${file}: impostor: image '${img.name}' is ${img.mimeType}, which the packer does not decode; baked with its material's factor`);
      }
      decodedImages.set(img, pixels);
    }
    texture = decodedImages.get(img) ?? null;
  }
  return {
    positions: s.position, normals: s.normal, uvs, colors: s.color, indices: part.prim.indices,
    material: {
      baseColorFactor: material.baseColorFactor, baseColorTexture: texture, alphaMode: material.alphaMode,
      alphaCutoff: material.alphaCutoff, doubleSided: material.doubleSided,
    },
  };
}
