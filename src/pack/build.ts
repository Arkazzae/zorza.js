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

import type { PackToc, VertexLayoutName } from '../asset/pack-format.ts';
import { resolveCodecs, type PackCodecs, type ResolvedCodecs } from './codecs.ts';
import { GlbError } from './glb.ts';
import type { PackBudget } from './glb.ts';
import { checkBuildOptions, checkInputs } from './build-arguments.ts';
import type { MeshBuildStats } from './geometry.ts';
import type { NodeSelector } from './select.ts';
import {
  encodeInThread, variantJobs, type EncodeJob, type EncodeRunner, type TextureCompressionName, type VariantLayout, type VariantPlan,
} from './texture-variants.ts';
import type { ImpostorGridKind } from './impostor.ts';
import type { VolumeSidecarInput } from './volume-sidecar.ts';
import { inImage, startPackBuild } from './build-state.ts';
import type { PackStatic, PackStaticNode } from './statics.ts';
import { packInput } from './build-model.ts';
import { planVariantsOf, storeVariants } from './build-variants.ts';
import { writeBuild } from './build-write.ts';

export { GENERATOR } from './build-write.ts';
export type { PackStatic, PackStaticNode } from './statics.ts';
export { UV_TEXEL_LIMIT } from './build-meshes.ts';

/** @experimental One GLB file and what to make of it (buildPack). */
export interface PackInput {
  /** File name used in messages and stored as the model source; pass a basename. */
  file: string;
  bytes: Uint8Array;
  /** glTF scene index. Defaults to the document's default scene, then the first scene. */
  scene?: number;
  /** Preserve the chosen scene's hierarchy, cameras, lights and visibility at rest. @default false */
  authored?: boolean;
  /** Keep these scalar keys from scene and node extras with authored enabled. @default [] */
  extras?: readonly string[];
  /**
   * Keep a mesh that several copies show (EXT_mesh_gpu_instancing instances, and nodes that repeat a mesh) once, in its
   * own space, with a placement for each copy (TocMesh.placements), instead of baking a copy of the vertices for each.
   * scene.add, addAuthoredModel, placeSharedModel and a static `{ model }` place every copy; picking names its source node
   * and instance. Skinned, morphed, rigidly animated, volume and sheared copies are baked as without it, with a warning.
   * A pack made with it needs a reader from 0.9.0; without it packs keep their bytes. Not with `impostor`.
   * @default false
   */
  sharedGeometry?: boolean;
  /**
   * Rounds this model's vertex positions to multiples of this many metres, in each mesh's own coordinates, so that
   * separate meshes that meet give one point the same float32 and no background shows between them. A power of two
   * (1/2048 is 0.5 mm of precision). Use it for level geometry: the corners, and the distances between the origins, of
   * meshes that shall meet are multiples of the step. A mesh wider than 65,535 steps takes the step times the power of
   * two that holds it, and its shared points with finer meshes may round apart. Meshes within 32,768 steps of their frame's
   * origin give the same float32 on every GPU; others differ by at most step / 512 where it fuses multiply and add. Skinned meshes and impostor models keep their own box.
   * A reader before 0.9.0 opens the pack and culls these meshes by their decode boxes, so more of them are drawn.
   * Absent: each mesh's own box, the finest it can have, and the pack is as it was without the option, byte for byte.
   */
  positionStep?: number;
  /**
   * Makes every node that places a mesh a static of its own, and asks this function for each one's flags (and for each
   * EXT_mesh_gpu_instancing instance): lightMask, castShadows, visibility, group. Meshes are kept once, as with
   * sharedGeometry, which this implies; placeSharedModel and packLevel return the statics with their flags. Skinned
   * nodes stay as they are. Not with authored or impostor, nor for a model with animated, selected or morphed nodes.
   * A function cannot cross to pack workers: buildPack only. A pack made with it needs a reader from 0.9.0.
   */
  statics?: (node: PackStaticNode) => PackStatic | void;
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
   * keeps the glTF attribute `_bend` of every primitive that has it, with its values untouched, in this order. A mesh is made
   * of parts with the same attributes, so parts with and without one are packed into separate meshes. Names follow
   * the pack format's rules (vertexAttributeNameProblem). Absent or empty: every application attribute is ignored with
   * a warning, and the model is packed as it was without the option, byte for byte.
   *
   * A name may carry the format its values are stored in: `'bounce:unorm8x4'`, `'float16x2'`, `'float16x4'` or
   * `'float32'` (VertexAttributeFormat, from 0.9.0). Without one an attribute whose accessors are all normalized unsigned
   * bytes, two or more a vertex, is kept as `unorm8x4`, and any other as float32. A value the format cannot hold fails the pack.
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
  /** The step the mesh's positions are multiples of (PackInput.positionStep): larger than asked where it did not fit. */
  positionStep?: number;
  /** Copies of a mesh kept once (PackInput.sharedGeometry); absent for a baked mesh. */
  copies?: number;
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
  /** The TOC's JSON in bytes. */
  tocLength: number;
  /** The bytes the TOC takes in the file: fewer than tocLength when it is stored compressed. */
  tocStoredLength: number;
  totalBytes: number;
}

export type SectionOrder = 'priority' | 'input';

/** @experimental The options of buildPack; zorzajs/pack exports them as PackBuildOptions. */
export interface BuildOptions {
  order?: SectionOrder;
  /**
   * False stores the TOC as plain JSON at any size, which readers before 0.9.0 open. By default a TOC of 4 KiB or more
   * is stored compressed (pack header flag 1), which only readers from 0.9.0 open.
   * @default true
   */
  compressToc?: boolean;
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
  /**
   * A pack whose textures this one shares: `toc` of the opened library (openPack), and the `name` this pack records and
   * the reader's messages give. An image the library holds in the same way (same bytes, same uses, same block families
   * and footprint) is left out, and Pack.content then needs the library (PackContentOptions.library). Default: none.
   */
  library?: { readonly name: string; readonly toc: PackToc };
}


/** @experimental A pack's bytes, its TOC, what went into it, and the warnings about its input. */
export interface PackResult {
  bytes: Uint8Array;
  toc: PackToc;
  stats: PackStats;
  warnings: string[];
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

/**
 * The first part of a build: every input read and every section made, except the block-compressed variants, which are
 * planned and charged to their files' budgets. Refuses what buildPack refuses, in the same order.
 */
export function preparePack(inputs: PackInput[], buildOptions: BuildOptions = {}): PreparedPack {
  checkInputs(inputs);
  // The options, each read once and checked.
  const options = checkBuildOptions(buildOptions);
  const codecs = resolveCodecs(options.codecs);
  const build = startPackBuild(options, codecs);

  for (const input of inputs) {
    try {
      packInput(build, input);
    } catch (e) {
      if (e instanceof GlbError) throw e;
      // Malformed JSON shapes (null entries, wrong types) surface as TypeErrors; name the file.
      throw new GlbError(`${input.file}: malformed glTF (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  // Block-compressed variants, once every input has added its usages to the images it shares (build-variants.ts):
  // planned and charged here, stored once their blocks are encoded.
  const planned = planVariantsOf(build);

  const finish = (encoded: readonly EncodedTexture[]): PackResult => {
    const stored = storeVariants(build, planned, encoded);
    const written = writeBuild(build, inputs, stored);
    const { warnings, assets } = build;
    const { textureVariants } = stored;
    return {
      bytes: written.bytes,
      toc: written.toc,
      warnings,
      stats: {
        assets,
        textureVariants,
        sections: written.sections.map((s) => ({ name: s.name, kind: s.kind, rawLength: s.rawLength, length: s.length, codec: s.codec })),
        tocLength: written.tocLength,
        tocStoredLength: written.tocStoredLength,
        totalBytes: written.bytes.length,
      },
    };
  };
  return { textures: planned.textures, codecs, finish };
}
