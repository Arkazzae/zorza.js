// The pack's table of contents, re-exported by pack-format.ts: its types, with the constants and layout helpers that
// size each section. The packer (src/pack/) fills a PackToc, and the reader (src/asset/pack-reader.ts) trusts one
// once pack-toc-check.ts has validated it.

import type { VertexAttributeFormat } from '../scene-contract/content-types.ts';
import type { BlockFormat } from '../gpu/texture-levels.ts';
import type { VertexLayoutName } from './pack-codec.ts';

// ---------------------------------------------------------------------------
// Table of contents

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Vec4 = [number, number, number, number];

export type SectionCodec = 'raw' | 'deflate-raw';
export type SectionKind = 'vertices' | 'indices' | 'image' | 'skeleton' | 'clip' | 'morph' | 'volume';

export interface TocSection {
  /** Debug name, e.g. 'mesh/tankard/vertices'. */
  name: string;
  kind: SectionKind;
  /** Byte offset from the start of the file, 8-aligned. */
  offset: number;
  /** Stored byte length. */
  length: number;
  /** Decoded byte length. */
  rawLength: number;
  codec: SectionCodec;
  /** CRC-32 of the stored bytes. */
  crc32: number;
}

/** One source asset (one prepared GLB): what `scene.spawn(name)` looks up. */
export interface TocModel {
  name: string;
  /** Source file basename, for diagnostics. */
  source: string;
  meshes: number[];
  materials: number[];
  /** Optional KHR_materials_variants import. Draws use the default material until zorzajs/variants selects another. */
  materialVariants?: TocMaterialVariants;
  /** Index into skeletons, or −1. */
  skeleton: number;
  clips: number[];
  /**
   * Model-space AABB at rest (the bind pose for skinned meshes), whatever the
   * clips do: a game stands the model on the ground with it. What the meshes
   * reach while clips play is in each mesh's bounds.
   */
  boundsMin: Vec3;
  boundsMax: Vec3;
  /**
   * Nodes the pack author selected (src/pack PackInput.nodes), in selection order: an entry's position is its
   * model-local id. Each is a joint of the model's skeleton, posed per placement by the ordinary pose evaluation.
   * Present only when nodes were selected; a model without keeps its static bake.
   */
  nodes?: TocModelNode[];
  /** Source scene at rest, separate from the joints in nodes. Present with PackInput.authored. */
  authored?: TocAuthoredScene;
  /** The model's points and lines (glTF primitive modes 0 to 3), each a set the game draws. Absent when it has none. */
  lines?: TocLines[];
  /**
   * The model baked as an impostor for its distant level (src/pack/impostor.ts, PackInput.impostor): written only
   * for a model the pack author asked one for, so other packs keep their bytes.
   */
  impostor?: TocImpostor;
}

/**
 * Points or lines of a model (src/pack/lines.ts): a glTF primitive of mode 0 to 3, its positions baked into model
 * space. Drawn and picked as one set (src/render/lines.ts LinesDesc): point k is entry k of the draw, segment k the
 * entries 2k and 2k + 1, a strip's segment k the entries k and k + 1.
 */
export interface TocLines {
  name: string;
  /** POINTS: 'points'; LINES: 'segments'; LINE_STRIP: 'strip'; LINE_LOOP: 'strip' closed by its first vertex. */
  kind: 'points' | 'segments' | 'strip';
  vertexCount: number;
  /** A 'vertices' section of float32 x, y, z per vertex, model space. */
  positions: number;
  /** A 'vertices' section of float32 linear r, g, b, a per vertex, or −1. */
  colors: number;
  /** An 'indices' section of uint32 indices, or −1 for the vertices in order. */
  indices: number;
  /** Entries of `indices` (0 without). */
  indexCount: number;
  boundsMin: Vec3;
  boundsMax: Vec3;
}

/**
 * A baked impostor (TocModel.impostor): `grid` × `grid` tiles of `tile` texels, tile (i, j) the model seen from the
 * direction (hemi-)octahedral-decoded at ((i + 0.5) / grid, (j + 0.5) / grid) in the model's frame, an orthographic
 * view fitted to the sphere (center, radius). The colour atlas (usage impostorColor, sRGB, straight coverage in alpha)
 * and the normal atlas (impostorNormal, linear: the model-frame normal octahedral in rg, depth toward the viewer over
 * the sphere's diameter in b, coverage in a) are textures of the pack.
 */
export interface TocImpostor {
  kind: 'sphere' | 'hemisphere';
  grid: number;
  tile: number;
  color: number;
  normal: number;
  center: Vec3;
  radius: number;
}

/** Only explicitly selected scalar properties from a glTF extras object. */
export type TocAuthoredExtras = Record<string, string | number | boolean | null>;

/** Source definitions shared by every node that instantiates a camera. Distances are in scene units. */
export type TocAuthoredCamera = { source: number; name: string } & (
  | { type: 'perspective'; perspective: { yfov: number; znear: number; zfar?: number; aspectRatio?: number } }
  | { type: 'orthographic'; orthographic: { xmag: number; ymag: number; znear: number; zfar: number } }
);

/** KHR_lights_punctual in source units. Cone angles are in radians. A missing range has no finite cutoff. */
export interface TocAuthoredLight {
  source: number;
  name: string;
  type: 'directional' | 'point' | 'spot';
  color: Vec3;
  intensity: number;
  range?: number;
  spot?: { innerConeAngle: number; outerConeAngle: number };
}

export interface TocAuthoredNode {
  /** glTF node index. Display names can repeat. */
  source: number;
  name: string;
  /** Source node index of the parent, or −1 for a root. */
  parent: number;
  /** Local matrix in column-major order. Packed static vertices already include the world transform. */
  local: number[];
  /** Local visibility. A hidden ancestor hides the entire subtree. */
  visible: boolean;
  /** Indices in PackToc.meshes. */
  meshes?: number[];
  /** Index in TocAuthoredScene.cameras. */
  camera?: number;
  /** Index in TocAuthoredScene.lights. */
  light?: number;
  extras?: TocAuthoredExtras;
}

/** The chosen scene, with reachable nodes in parent-first order. */
export interface TocAuthoredScene {
  /** glTF scene index, or −1 when the file has no scenes. */
  source: number;
  name: string;
  nodes: TocAuthoredNode[];
  cameras: TocAuthoredCamera[];
  lights: TocAuthoredLight[];
  extras?: TocAuthoredExtras;
}

/** A selected node of a model (TocModel.nodes). */
export interface TocModelNode {
  /** The glTF node's name, else `node<source>`. Not necessarily unique: look a duplicate up by id. */
  name: string;
  /** The glTF node index in the source file, for diagnostics. */
  source: number;
  /** Its joint in the model's skeleton (TocModel.skeleton). */
  joint: number;
}

/** One draw: a contiguous index range with one material. */
export interface TocSubmesh {
  material: number;
  /** First index in the mesh index buffer (in indices, not bytes). Indices are absolute (baseVertex 0). */
  firstIndex: number;
  indexCount: number;
  boundsMin: Vec3;
  boundsMax: Vec3;
}

/** A source glTF primitive instance inside a submesh, so games can hide or draw parts. */
export interface TocPart {
  name: string;
  submesh: number;
  firstIndex: number;
  indexCount: number;
  /**
   * For a copy of an EXT_mesh_gpu_instancing node: the glTF node index and the instance within it. Written only for
   * those parts, both or neither, so packs of other models are unchanged.
   */
  node?: number;
  instance?: number;
}

/** One pack material and the indices of its variants in the model's names. */
export interface TocVariantMapping {
  material: number;
  variants: number[];
}

export interface TocMaterialVariants {
  /** In source order. The index identifies a variant even for duplicate names. */
  names: string[];
  /** Pack mesh index and the part within that mesh. Its submesh still supplies the default material. */
  bindings: { mesh: number; part: number; mappings: TocVariantMapping[] }[];
  /**
   * From 0.9.0: the meshes were built for switching. Parts that differ under a variant have their own submeshes, and
   * mirrored seams are split for a variant's normal map.
   */
  prepared?: true;
  /** Model-local set of points or lines with an explicit default pack material. */
  lines?: { line: number; material: number; mappings: TocVariantMapping[] }[];
}

/**
 * A mesh's own vertex attribute (MeshInput.attributes, TocMesh.attributes): 1 to 4 float32 values per vertex, named
 * as shader hooks and materials ask for it. Names follow VERTEX_ATTRIBUTE_NAME, are unique in a mesh, and are none of
 * the built-in inputs (VERTEX_ATTRIBUTE_RESERVED, any case) nor start with gl_ or a_ (any case); a mesh has at most
 * MAX_VERTEX_ATTRIBUTES of them, MAX_VERTEX_ATTRIBUTE_FLOATS floats a vertex in all.
 */
export const VERTEX_ATTRIBUTE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
export const VERTEX_ATTRIBUTE_RESERVED: readonly string[] = [
  'position', 'normal', 'tangent', 'uv', 'uv0', 'uv1', 'color', 'joints', 'weights', 'secondaryUv', 'morph', 'lightmapUv', 'instance',
];
export const MAX_VERTEX_ATTRIBUTES = 4;
export const MAX_VERTEX_ATTRIBUTE_FLOATS = 16;

/** Why `name` cannot name a vertex attribute, or null when it can. */
export function vertexAttributeNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !VERTEX_ATTRIBUTE_NAME.test(name)) {
    return 'is not a name of 1 to 32 letters, digits and underscores starting with a letter';
  }
  const lower = name.toLowerCase();
  if (VERTEX_ATTRIBUTE_RESERVED.some((r) => r.toLowerCase() === lower)) return 'is a built-in vertex input';
  if (lower.startsWith('gl_') || lower.startsWith('a_')) return 'starts with gl_ or a_, which shaders reserve';
  return null;
}

/** Why a list of attribute (name, size) pairs cannot be one mesh's, or null when it can. */
export function vertexAttributeListProblem(list: readonly { readonly name: string; readonly size: number }[]): string | null {
  if (list.length > MAX_VERTEX_ATTRIBUTES) return `has ${list.length} attributes; a mesh has at most ${MAX_VERTEX_ATTRIBUTES}`;
  let floats = 0;
  for (let i = 0; i < list.length; i++) {
    const { name, size } = list[i];
    const bad = vertexAttributeNameProblem(name);
    if (bad !== null) return `attribute ${i} '${String(name)}' ${bad}`;
    if (!(size === 1 || size === 2 || size === 3 || size === 4)) return `attribute '${name}' has size ${String(size)}, not 1 to 4 floats`;
    for (let j = 0; j < i; j++) if (list[j].name.toLowerCase() === name.toLowerCase()) return `attribute '${name}' is named twice`;
    floats += size;
  }
  if (floats > MAX_VERTEX_ATTRIBUTE_FLOATS) return `has ${floats} attribute floats a vertex; a mesh has at most ${MAX_VERTEX_ATTRIBUTE_FLOATS}`;
  return null;
}

/**
 * A mesh's vertex attribute in the TOC: its values in a 'vertices' section in vertex order, `size` little-endian float32
 * a vertex, or one element of `format` a vertex (attribute-format.ts).
 */
export interface TocVertexAttribute {
  name: string;
  size: number;
  /** Written for a compact format only, so other packs keep their bytes. */
  format?: VertexAttributeFormat;
  section: number;
}

export interface TocMesh {
  name: string;
  model: number;
  layout: VertexLayoutName;
  vertexStride: number;
  vertexCount: number;
  /** Section index of the vertex bytes (vertexCount × vertexStride). */
  vertices: number;
  /** Optional vertices section containing two little-endian float32 material UV values per vertex. */
  secondaryUv?: number;
  /** The mesh's own vertex attributes, in order; written only for a mesh that has some, so other packs keep their bytes. */
  attributes?: TocVertexAttribute[];
  /**
   * A 'vertices' section of placements.ts records: this mesh is in its own space and shows once per record, not once in
   * model space (PackInput.sharedGeometry). Written only for such a mesh, so other packs keep their bytes.
   */
  placements?: number;
  /**
   * From 0.9.0 (PackInput.statics): the mesh's records within `placements`, [first, count] of 64-byte records of the
   * model's statics section, which its meshes share.
   */
  placementRange?: [number, number];
  /** Section index of the index bytes (indexCount × 2 or 4, padded to a multiple of 4). */
  indices: number;
  /** uint16 exactly when vertexCount ≤ 65 535. */
  indexFormat: 'uint16' | 'uint32';
  indexCount: number;
  /**
   * position = positionOffset + positionScale · unorm16(xyz). Meshes split
   * from one source group share one quantisation box, so their seams match.
   */
  positionOffset: Vec3;
  positionScale: Vec3;
  /**
   * Present on a mesh packed with PackInput.positionStep: positionScale is 65,535 of these steps on every axis, and
   * boundsMin/boundsMax are the box to cull with, which the decode box is much wider than. Written only then.
   */
  positionStep?: number;
  /** uv0 = uv0Offset + uv0Scale · unorm16(uv.xy). uv.zw is the lightmap UV in [0, 1] directly. */
  uv0Offset: Vec2;
  uv0Scale: Vec2;
  hasUv0: boolean;
  hasUv1: boolean;
  /**
   * Present (true) when uv.zw holds glTF COLOR_0 instead of the lightmap UV: bytes 20–23 of every
   * vertex are linear R, G, B, A in unorm8 (VEC3 colours with A = 255, parts without COLOR_0 white).
   * hasUv1 is then false. Written only when true, so packs without vertex colours are unchanged.
   */
  vertexColors?: boolean;
  /**
   * AABB of this mesh's vertices, tight (it may be smaller than the
   * quantisation box). For a skinned mesh whose skeleton has clips it covers
   * the bind pose, the rest pose and every pose of those clips, so it may be
   * larger than the quantisation box; the reader gives the renderer the two
   * boxes together to cull with.
   */
  boundsMin: Vec3;
  boundsMax: Vec3;
  submeshes: TocSubmesh[];
  parts: TocPart[];
  /** Index into skeletons for the skinned layout, −1 for static. */
  skeleton: number;
  /**
   * Morph targets of the mesh (glTF primitive targets), present only on a mesh that has them, so packs
   * without morph targets are unchanged. A mesh with targets holds the primitives of one glTF mesh on one
   * node (they share its weights) and nothing else. boundsMin/boundsMax then cover every shape the
   * weights can give it (MorphBounds in src/pack/geometry.ts).
   */
  morph?: TocMorph;
}

/** Morph targets of one pack mesh (ARCHITECTURE.md §8). */
export interface TocMorph {
  /** Number of targets: the glTF mesh's, in its order. */
  targets: number;
  /** Section of kind 'morph' with the deltas (MORPH_WORDS). */
  section: number;
  /** What each target stores per vertex: 1 position; 2 position and normal; 3 position, normal and tangent. */
  attributes: number;
  /** Three per target: the scale of its position, normal and tangent deltas (dequantizeMorphDelta); 0 where none. */
  scales: number[];
  /** Default weight of each target: the node's weights, else the mesh's, else 0. */
  weights: number[];
  /** Target names when the file gives them (mesh.extras.targetNames). */
  names?: string[];
  /** Skeleton whose clips animate these weights, or −1; the weights are its morph weights firstWeight … firstWeight + targets − 1. */
  skeleton: number;
  firstWeight: number;
}

/**
 * 'specular' and 'specularColor' are KHR_materials_specular's textures, read in A and in RGB (sRGB); they
 * appear only in packs with that extension. An image used for either is drawn from its sRGB texture.
 * 'clearcoat', 'clearcoatRoughness' and 'clearcoatNormal' are KHR_materials_clearcoat's, read in R, in G and as a
 * normal map, all linear; they appear only in packs with a coat.
 */
export type TextureUsage =
  | 'baseColor' | 'normal' | 'occlusion' | 'metallicRoughness' | 'emissive' | 'specular' | 'specularColor' | 'transmission' | 'thickness'
  | 'clearcoat' | 'clearcoatRoughness' | 'clearcoatNormal' | 'sheenColor' | 'sheenRoughness' | 'diffuseRoughness' | 'iridescence' | 'iridescenceThickness' | 'anisotropy' | 'bump'
  | 'impostorColor' | 'impostorNormal';
/** Every TextureUsage, in the order of the type. */
export const TEXTURE_USAGES: readonly TextureUsage[] = [
  'baseColor', 'normal', 'occlusion', 'metallicRoughness', 'emissive', 'specular', 'specularColor', 'transmission', 'thickness',
  'clearcoat', 'clearcoatRoughness', 'clearcoatNormal', 'sheenColor', 'sheenRoughness', 'diffuseRoughness', 'iridescence', 'iridescenceThickness', 'anisotropy', 'impostorColor', 'impostorNormal', 'bump',
];
export type TextureColorSpace = 'srgb' | 'linear' | 'both';
export type TextureMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/avif';

/**
 * A block format a texture variant stores, by its WebGPU name (src/gpu/block-formats.ts BLOCK_FORMAT_INFO): BC7 for
 * RGBA colour (sRGB) or data (linear) and BC5 for the X and Y of a normal map; ASTC in any of its 14 footprints for
 * colour or data, its linear formats also for a normal map; ETC2 RGB8 or RGBA8 for colour or data and EAC RG11 for a
 * normal map.
 */
export type TextureBlockFormat = BlockFormat;

/** What the reader and the validator need to know about a variant's format (textureVariantFormat). */
export interface TextureVariantFormat {
  readonly family: 'bc' | 'astc' | 'etc2';
  /** The uses it serves: sRGB colour, linear data, a normal map's X and Y (one linear ASTC format serves both). */
  readonly uses: readonly ('srgb' | 'linear' | 'normal')[];
  readonly srgb: boolean;
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly blockBytes: number;
}

/** Every valid variant format name: BC7 and BC5, ETC2 RGB8 and RGBA8 and EAC RG11, ASTC in its 14 footprints. */
const VARIANT_FORMAT = /^(?:bc7-rgba-unorm(?:-srgb)?|bc5-rg-unorm|etc2-rgba?8unorm(?:-srgb)?|eac-rg11unorm|astc-(4x4|5x[45]|6x[56]|8x[568]|10x(?:5|6|8|10)|12x1[02])-unorm(?:-srgb)?)$/;
const SRGB_USE = ['srgb'] as const, LINEAR_USE = ['linear'] as const, NORMAL_USE = ['normal'] as const, DATA_USES = ['linear', 'normal'] as const;

/**
 * What a variant's format is, derived from its name, or null for a name that is no variant format: the family is the
 * prefix (eac is ETC2's), sRGB the suffix, the footprint in an ASTC name and 4 × 4 otherwise, a block 8 bytes for ETC2
 * RGB8 and 16 for every other, and the uses follow from family and colour space. The reader needs no table of the
 * formats for this (src/gpu/block-formats.ts holds it; a test holds this rule to it).
 */
export function textureVariantFormat(name: unknown): TextureVariantFormat | null {
  const m = typeof name === 'string' ? VARIANT_FORMAT.exec(name) : null;
  if (m === null) return null;
  const n = name as string, srgb = n.endsWith('-srgb');
  const family = n.startsWith('bc') ? 'bc' : n.startsWith('astc') ? 'astc' : 'etc2';
  const [blockWidth, blockHeight] = m[1] === undefined ? [4, 4] : m[1].split('x').map(Number);
  const uses = srgb ? SRGB_USE : n.startsWith('bc5') || n.startsWith('eac') ? NORMAL_USE : family === 'astc' ? DATA_USES : LINEAR_USE;
  return { family, uses, srgb, blockWidth, blockHeight, blockBytes: n.startsWith('etc2-rgb8') ? 8 : 16 };
}

/**
 * Bytes of a w × h level of a block format: whole blocks of its footprint (4 × 4 for BC and ETC2, up to 12 × 12 for
 * ASTC), a block at an edge or larger than the level counted whole.
 */
export function textureLevelBytes(format: TextureBlockFormat, width: number, height: number): number {
  const f = textureVariantFormat(format)!;
  return Math.ceil(width / f.blockWidth) * Math.ceil(height / f.blockHeight) * f.blockBytes;
}

/** Levels of a full mip chain of a w × h texture (sides 1 to 2³¹ − 1), down to 1 × 1: floor(log2(max side)) + 1. */
export function textureLevelCount(width: number, height: number): number {
  return 32 - Math.clz32(Math.max(width, height));
}

/** Where one mip level of a texture variant lies in the variant's section: a byte range of its decoded bytes. */
export interface TocTextureLevel {
  offset: number;
  length: number;
}

/**
 * A copy of a texture prepared offline in a format the device samples as it is (src/pack/bc.ts, or given as a KTX2
 * file): its mip chain, largest level first, in one 'image' section. Level i is max(1, width >> i) × max(1, height >> i)
 * texels and takes textureLevelBytes of them; the chain may stop before 1 × 1.
 */
export interface TocTextureVariant {
  format: TextureBlockFormat;
  section: number;
  /** Size of level 0, in texels: whole blocks of the format (multiples of 4 for BC and ETC2, of the footprint for ASTC). */
  width: number;
  height: number;
  levels: TocTextureLevel[];
}

/** An encoded image stored untouched; the browser decodes it. */
export interface TocTexture {
  name: string;
  mimeType: TextureMimeType;
  /** The encoded image's section, or −1 when the pack stores only the texture's variants (packed without an image fallback). */
  section: number;
  /** From the image header (0 when the header could not be read). */
  width: number;
  height: number;
  /** srgb for base colour and emissive, linear for normal and ORM data; both when shared. */
  colorSpace: TextureColorSpace;
  usages: TextureUsage[];
  /** Content hash used for de-duplication (first 16 hex digits of SHA-256). */
  hash: string;
  /**
   * Block-compressed copies for the reader to load in place of the image on a device that samples their family
   * (chooseTextureVariant). Each serves at least one of the texture's uses, no format appears twice, and within one
   * family at most one variant serves each use (validatePackToc). Absent in a pack packed without them.
   */
  variants?: TocTextureVariant[];
  /** From 0.9.0 (BuildOptions.library): the library holds the image and its variants; `section` is −1. */
  library?: true;
}

export type AddressMode = 'repeat' | 'clamp-to-edge' | 'mirror-repeat';
export type FilterMode = 'linear' | 'nearest';

/** Field names match GPUSamplerDescriptor. */
export interface TocSampler {
  addressModeU: AddressMode;
  addressModeV: AddressMode;
  magFilter: FilterMode;
  minFilter: FilterMode;
  mipmapFilter: FilterMode;
  /** False when the glTF min filter asks for no mipmapping. */
  mipmaps: boolean;
}

/**
 * KHR_texture_transform as the file gives it: uv' = T(offset) · R(rotation) · S(scale) · uv
 * (the matrix: affineOfTransform in texture-transform.ts). Where it is applied: TocMaterial.uvBake.
 */
export interface TocTextureTransform {
  offset: Vec2;
  rotation: number;
  scale: Vec2;
}

export interface TocTextureRef {
  texture: number;
  texCoord: number;
  sampler: TocSampler;
  transform: TocTextureTransform | null;
}

export type ColorChannel = 'r' | 'g' | 'b' | 'a';

export interface TocChannelRef extends TocTextureRef {
  channel: ColorChannel;
}

export type AlphaMode = 'opaque' | 'mask' | 'blend';

/** KHR_materials_specular as the file gives it (the extension's defaults filled in). */
export interface TocSpecular {
  /** specularFactor (1 when absent). */
  factor: number;
  /** specularColorFactor, linear RGB, may exceed 1 ([1, 1, 1] when absent). */
  colorFactor: Vec3;
  /** specularTexture: the weight, in A. */
  texture: TocTextureRef | null;
  /** specularColorTexture: the colour, in RGB, sRGB. */
  colorTexture: TocTextureRef | null;
}

/** EXT_materials_bump (draft) as the file gives it: the height is the texture's R times `factor`. */
export interface TocBump {
  factor: number;
  heightSpace: 'object' | 'world';
  texture: TocTextureRef;
}

/** KHR_materials_anisotropy as the file gives it (the extension's defaults filled in). */
export interface TocAnisotropy {
  /** anisotropyStrength, in (0, 1]. */
  strength: number;
  /** anisotropyRotation, in radians. */
  rotation: number;
  /** anisotropyTexture: linear, the direction in RG and the strength in B. */
  texture: TocTextureRef | null;
}

/** KHR_materials_iridescence as the file gives it (the extension's defaults filled in). */
export interface TocIridescence {
  /** iridescenceFactor, in (0, 1]. */
  factor: number;
  /** iridescenceIor, at least 1. */
  ior: number;
  /** iridescenceThicknessMinimum, in nm. */
  thicknessMinimum: number;
  /** iridescenceThicknessMaximum, in nm. */
  thicknessMaximum: number;
  /** iridescenceTexture: linear, in R. */
  texture: TocTextureRef | null;
  /** iridescenceThicknessTexture: linear, in G. */
  thicknessTexture: TocTextureRef | null;
}

/** KHR_materials_diffuse_roughness as the file gives it (the extension's defaults filled in). */
export interface TocDiffuseRoughness {
  /** diffuseRoughnessFactor, in (0, 1]. */
  factor: number;
  /** diffuseRoughnessTexture: linear, in R. */
  texture: TocTextureRef | null;
}

/** KHR_materials_sheen as the file gives it (the extension's defaults filled in). */
export interface TocSheen {
  /** sheenColorFactor, not black. */
  colorFactor: Vec3;
  /** sheenRoughnessFactor (0 when absent), in [0, 1]. */
  roughnessFactor: number;
  /** sheenColorTexture: sRGB, in RGB. */
  colorTexture: TocTextureRef | null;
  /** sheenRoughnessTexture: linear, in A. */
  roughnessTexture: TocTextureRef | null;
}

/**
 * KHR_materials_clearcoat as the file gives it (the extension's defaults filled in), kept only for a coat: a factor
 * of zero turns the layer off, and such a material is packed without it.
 */
export interface TocClearcoat {
  /** clearcoatFactor, in (0, 1]. */
  factor: number;
  /** clearcoatRoughnessFactor (0 when absent), in [0, 1]. */
  roughnessFactor: number;
  /** clearcoatTexture: the coat's strength, in R. */
  texture: TocTextureRef | null;
  /** clearcoatRoughnessTexture: the coat's roughness, in G. */
  roughnessTexture: TocTextureRef | null;
  /** clearcoatNormalTexture: the coat's own normal map; without one the coat is not normal-mapped, whatever the base is. */
  normalTexture: TocTextureRef | null;
  /** clearcoatNormalTexture.scale (1 when absent). */
  normalScale: number;
}

/** Transmission and volume properties. An omitted attenuation distance means infinity. */
export interface TocGlass {
  transmissionFactor: number;
  thicknessFactor: number;
  /** KHR_materials_dispersion; omitted at its default of zero. */
  dispersion?: number;
  /** Axis lengths of the glTF node transform baked into the mesh. Identity when absent. */
  thicknessScale?: Vec3;
  attenuationDistance?: number;
  attenuationColor: Vec3;
  transmissionTexture: TocTextureRef | null;
  thicknessTexture: TocTextureRef | null;
}

export interface TocMaterial {
  name: string;
  model: number;
  alphaMode: AlphaMode;
  alphaCutoff: number;
  doubleSided: boolean;
  unlit: boolean;
  baseColorFactor: Vec4;
  metallicFactor: number;
  roughnessFactor: number;
  emissiveFactor: Vec3;
  /** KHR_materials_emissive_strength (1 when absent). */
  emissiveStrength: number;
  normalScale: number;
  occlusionStrength: number;
  baseColorTexture: TocTextureRef | null;
  normalTexture: TocTextureRef | null;
  emissiveTexture: TocTextureRef | null;
  /** Which image and channel feeds each ORM input (glTF: occlusion R, roughness G, metallic B). */
  occlusion: TocChannelRef | null;
  roughness: TocChannelRef | null;
  metallic: TocChannelRef | null;
  /**
   * True when every present ORM input reads one texture with the same
   * texCoord and transform at R/G/B, so it can be bound directly as the ORM slot.
   */
  ormPacked: boolean;
  /** KHR_materials_specular; written only when the material has it, so other packs keep their bytes. */
  specular?: TocSpecular;
  ior?: number;
  glass?: TocGlass;
  /** KHR_materials_clearcoat; written only when the material has a coat, so other packs keep their bytes. */
  clearcoat?: TocClearcoat;
  /** KHR_materials_sheen; written only when its colour factor is not black, so other packs keep their bytes. */
  sheen?: TocSheen;
  /** KHR_materials_diffuse_roughness; written only when its factor is above zero, so other packs keep their bytes. */
  diffuseRoughness?: TocDiffuseRoughness;
  /** KHR_materials_iridescence; written only when its factor is above zero, so other packs keep their bytes. */
  iridescence?: TocIridescence;
  /** KHR_materials_anisotropy; written only when its strength is above zero, so other packs keep their bytes. */
  anisotropy?: TocAnisotropy;
  /** EXT_materials_bump; written only when its factor is not zero, so other packs keep their bytes. */
  bump?: TocBump;
  /**
   * What the packer already applied to the uv0 of every part it packed with this material:
   * uv0 = matrix · TEXCOORD_<texCoord>, matrix = [a, b, c, d] (u' = a·u + b·v, v' = c·u + d·v).
   * Present only when the material's first textured slot (base colour, then normal, ORM, emissive,
   * specular, specular colour) has a transform that rotates or mirrors, or uses TEXCOORD_1; the rest of
   * every transform is left to the reader (placeMaterialUv in texture-transform.ts). Absent: uv0 is
   * TEXCOORD_0 untouched.
   */
  uvBake?: { texCoord: number; matrix: [number, number, number, number] };
  /** True when alternate texture references sample an independent material UV stream. */
  secondaryUv?: true;
}

export interface TocSkeleton {
  name: string;
  model: number;
  jointCount: number;
  /** Joint names, parents first. */
  names: string[];
  /** Parent joint index, −1 for roots; always smaller than the joint's own index. */
  parents: number[];
  /** Section holding the float data described by skeletonSectionLayout. */
  section: number;
  /**
   * Morph weights its clips animate, besides its joints: the rest value of each (the default weights of the
   * meshes that name this skeleton in TocMorph.skeleton, at their firstWeight). Present only when there are any.
   */
  morphWeights?: number[];
}

/**
 * Skeleton section, f32 little-endian, offsets in floats:
 * rootMatrix (16, column-major world transform of the roots' non-joint
 * ancestors), inverseBind (16 per joint), restTranslation (3 per joint),
 * restRotation (4 per joint, xyzw), restScale (3 per joint).
 */
export function skeletonSectionLayout(jointCount: number): {
  rootMatrix: number;
  inverseBind: number;
  restTranslation: number;
  restRotation: number;
  restScale: number;
  floatCount: number;
} {
  const inverseBind = 16;
  const restTranslation = inverseBind + 16 * jointCount;
  const restRotation = restTranslation + 3 * jointCount;
  const restScale = restRotation + 4 * jointCount;
  return { rootMatrix: 0, inverseBind, restTranslation, restRotation, restScale, floatCount: restScale + 3 * jointCount };
}

export type ClipPath = 'translation' | 'rotation' | 'scale';
export type ClipInterpolation = 'step' | 'linear' | 'cubicspline';
export const CLIP_PATH_CODES: readonly ClipPath[] = ['translation', 'rotation', 'scale'];
/**
 * Path code of a morph-weight channel in a 'sampled-f32' clip (glTF path "weights"). Its `joint` word is the
 * first morph weight of the skeleton it drives (TocSkeleton.morphWeights), and bits 16–31 of its path word
 * hold how many consecutive weights it drives (n ≥ 1): every key has n values (3n for cubicspline: n
 * in-tangents, n values, n out-tangents, as glTF orders them). Only clips of skeletons with morph weights
 * have such channels, and they are never 'reduced-q16'.
 */
export const CLIP_PATH_WEIGHTS = 3;
/**
 * Path codes of material channels in a 'sampled-f32' clip (KHR_animation_pointer on a KHR_texture_transform property;
 * docs/architecture/assets-and-packs.md#material-animation-khr_animation_pointer-decision-23): the channel's `joint` word indexes TocClip.targets, which names the
 * model-local material and the texture slot; offset and scale have 2 floats per value, rotation 1 (×3 for
 * cubicspline). Readers of joint channels skip them; a clip with such channels is never 'reduced-q16'.
 */
export const CLIP_PATH_TEXTURE_OFFSET = 4;
export const CLIP_PATH_TEXTURE_ROTATION = 5;
export const CLIP_PATH_TEXTURE_SCALE = 6;
/**
 * Path code of a property channel in a 'sampled-f32' clip (KHR_animation_pointer on a factor, a light, a camera or a
 * node's visibility): the channel's `joint` word indexes TocClip.properties, and bits 16–31 of its path word hold the
 * floats per value (×3 for cubicspline). Never 'reduced-q16'.
 */
export const CLIP_PATH_PROPERTY = 7;

/** Floats per value of a channel with path code `path`: 3 translation or scale, 4 rotation, 2 or 1 a texture transform; `weights` for weights. */
export function clipPathFloats(path: number, weights = 1): number {
  switch (path) {
    case 1: return 4;
    case CLIP_PATH_WEIGHTS: case CLIP_PATH_PROPERTY: return weights;
    case CLIP_PATH_TEXTURE_OFFSET: case CLIP_PATH_TEXTURE_SCALE: return 2;
    case CLIP_PATH_TEXTURE_ROTATION: return 1;
    default: return 3;
  }
}

/** The texture slots a material channel can move (TocClipTarget.slot): the renderer's slots, both specular textures apart. */
export type TocTargetSlot = 'baseColor' | 'normal' | 'orm' | 'emissive' | 'specular' | 'specularColor' | 'transmission' | 'thickness';
export const TOC_TARGET_SLOTS: readonly TocTargetSlot[] = ['baseColor', 'normal', 'orm', 'emissive', 'specular', 'specularColor', 'transmission', 'thickness'];

/** What the material channels of a clip move (TocClip.targets): one texture slot of one of the model's materials. */
export interface TocClipTarget {
  /** Index into the model's materials (TocModel.materials). */
  material: number;
  slot: TocTargetSlot;
}

export const CLIP_INTERPOLATION_CODES: readonly ClipInterpolation[] = ['step', 'linear', 'cubicspline'];
export const CLIP_ENCODING_SAMPLED_F32 = 'sampled-f32';

export interface TocClip {
  name: string;
  model: number;
  /** Index into skeletons; −1 for a clip that moves no node, only materials (`targets`). */
  skeleton: number;
  duration: number;
  /**
   * Section codec-independent payload format. 'sampled-f32' (v1) is the glTF
   * sampled tracks as they are; see clipSectionLayout. 'reduced-q16' is the
   * keyframe-reduced, quantised form; see reducedClipSectionLayout.
   */
  encoding: string;
  section: number;
  /** Stored channels ('reduced-q16' leaves out channels equal to the rest pose). */
  channelCount: number;
  /** Time tracks; for 'reduced-q16' every channel is its own track (= channelCount). */
  trackCount: number;
  /**
   * The texture slots its material channels move (CLIP_PATH_TEXTURE_*), indexed by their `joint` word; written only on
   * a clip that has such channels, so other packs keep their bytes.
   */
  targets?: TocClipTarget[];
  /** What its property channels move (CLIP_PATH_PROPERTY), indexed by their `joint` word; written only with them. */
  properties?: TocPropertyTarget[];
}

/** One property a clip's property channels move (TocClip.properties). */
export interface TocPropertyTarget {
  /** A row of pointer-properties.ts. */
  property: string;
  /** A material: index into TocModel.materials. A light, camera or node: its glTF index (TocAuthoredScene `source`). */
  index: number;
  /** The file's value, which the clip returns to: one float per component (a switch 0 or 1). */
  rest: number[];
  /**
   * What the value goes with: the file's emissive strength for `emissive`, its emissive factor for
   * `emissiveStrength`, and [0] for the base colour of an opaque material, whose alpha glTF ignores.
   */
  other?: number[];
}

/**
 * 'sampled-f32' clip section, little-endian, u32 words then f32 data:
 *   [0] trackCount T, [1] channelCount C
 *   tracks   T × { keyCount, firstTime }                  (u32 each)
 *   channels C × { joint, path | interpolation << 8, track, firstValue }  (u32 each)
 *   data     f32 times of every track, then values of every channel
 * firstTime / firstValue index floats in `data`. A channel has keyCount
 * values of 3 (translation, scale) or 4 (rotation) floats, three times that
 * for cubicspline (in-tangent, value, out-tangent per key). A morph-weight
 * channel (CLIP_PATH_WEIGHTS) has path | interpolation << 8 | n << 16 and n
 * floats per value. A material channel (CLIP_PATH_TEXTURE_*) has its target in
 * `joint` (TocClip.targets) and 2 (offset, scale) or 1 (rotation) floats per value.
 */
export function clipSectionLayout(trackCount: number, channelCount: number): {
  tracks: number;
  channels: number;
  dataByteOffset: number;
} {
  const tracks = 2;
  const channels = tracks + 2 * trackCount;
  return { tracks, channels, dataByteOffset: (channels + 4 * channelCount) * 4 };
}

/** @experimental */
export interface TocVolume {
  name: string;
  model: number;
  section: number;
  width: number;
  height: number;
  depth: number;
  /** Adjacent slices are delta-coded modulo 256 before DEFLATE. */
  predictor?: 'z-delta';
}

export interface PackToc {
  format: 'zorza-pack';
  version: number;
  generator: string;
  sections: TocSection[];
  models: TocModel[];
  meshes: TocMesh[];
  materials: TocMaterial[];
  textures: TocTexture[];
  skeletons: TocSkeleton[];
  clips: TocClip[];
  /**
   * Named R8 density grids. Absent in packs that do not declare a volume sidecar.
   * @experimental
   */
  volumes?: TocVolume[];
  /** From 0.9.0: the library holding the textures marked `library`; absent without any. */
  library?: { name: string };
  /** Reserved for the scene description (placed instances, lights, probes); empty in v1 packs. */
  nodes: unknown[];
  lights: unknown[];
  probes: unknown[];
}
