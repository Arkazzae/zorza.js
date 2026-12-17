// Pack format (*.bin, magic 'ZRZ1'): constants, header and TOC types, vertex layouts and the
// quantisation helpers shared by the packer (src/pack/) and the runtime
// reader (src/asset/pack-reader.ts). Pure: no DOM, no node: imports.
//
// File layout (little-endian), ARCHITECTURE.md §8. Files are named *.bin
// (some hosts serve only a fixed list of extensions); the magic identifies them.
//
//   0   u32  magic 'ZRZ1'
//   4   u32  format version
//   8   u64  TOC offset, always 32
//   16  u32  TOC stored byte length (exact, without padding)
//   20  u32  flags (reserved, 0 in v1)
//   24  u32  CRC-32 of the stored TOC bytes
//   28  u32  CRC-32 of header bytes 0..27
//   32  TOC (UTF-8 JSON), zero-padded up to the first section (a multiple of 8)
//   ..  sections in loading-priority order, ascending offsets, each 8-aligned,
//       raw or deflate-raw; the file ends where the last section ends
//
// The TOC comes first so a sequential stream can hand out each section as
// soon as its bytes have arrived (a host may not honour HTTP range requests).

import { ERRORS_LINK } from '../core/errors-link.ts';
import { roundStep } from '../core/math/round-step.ts';
import type { BlockFormat } from '../gpu/texture-levels.ts';

export const PACK_MAGIC = 0x315a525a; // bytes 'Z' 'R' 'Z' '1' read as a little-endian u32
export const PACK_VERSION = 1;
export const PACK_HEADER_BYTES = 32;
export const PACK_SECTION_ALIGN = 8;
/** No header flags are defined in v1; any set bit is rejected. */
const PACK_KNOWN_FLAGS = 0;
/** Upper bound for the decoded TOC; the TOC holds metadata only, so anything larger is corrupt. */
export const PACK_MAX_TOC_BYTES = 64 * 1024 * 1024;
/** Upper bound for one decoded section. */
export const PACK_MAX_SECTION_BYTES = 1024 * 1024 * 1024;

export class PackError extends Error {
  constructor(message: string) {
    // ERRORS_LINK is empty here; the production build links a coded message to its row with it (errors-link.ts).
    super(message + ERRORS_LINK);
    this.name = 'PackError';
  }
}

export function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

// ---------------------------------------------------------------------------
// Vertex layouts (ARCHITECTURE.md §5)

export type VertexLayoutName = 'static' | 'skinned';
export type VertexAttributeName = 'position' | 'normalTangent' | 'uv' | 'joints' | 'weights';
/** Subset of GPUVertexFormat used by the two layouts. */
export type PackVertexFormat = 'unorm16x4' | 'snorm16x4' | 'uint8x4' | 'unorm8x4';

export interface VertexAttributeLayout {
  readonly name: VertexAttributeName;
  readonly format: PackVertexFormat;
  readonly offset: number;
  /** Default location; the renderer owns pipelines and may map names differently. */
  readonly shaderLocation: number;
}

export interface VertexLayout {
  readonly name: VertexLayoutName;
  readonly stride: number;
  readonly attributes: readonly VertexAttributeLayout[];
}

export const STATIC_VERTEX_STRIDE = 24;
export const SKINNED_VERTEX_STRIDE = 32;
/** unorm16x4: xyz quantised to the mesh AABB, w = bitangent sign (0 → −1, 65535 → +1). */
export const VERTEX_OFFSET_POSITION = 0;
/** snorm16x4: octahedral normal xy, octahedral tangent xy. */
export const VERTEX_OFFSET_NORMAL_TANGENT = 8;
/**
 * unorm16x4: uv0 xy quantised to the mesh uv0 range, uv1 xy = lightmap UV in [0, 1] as plain unorm16;
 * on a mesh with TocMesh.vertexColors, bytes 4–7 of it (VERTEX_OFFSET_COLOR) hold COLOR_0 instead.
 */
export const VERTEX_OFFSET_UV = 16;
/** unorm8x4 linear RGBA in the uv1 half of `uv`, on meshes with TocMesh.vertexColors only. */
export const VERTEX_OFFSET_COLOR = VERTEX_OFFSET_UV + 4;
/** uint8x4: skin joint indices (skinned layout only). */
export const VERTEX_OFFSET_JOINTS = 24;
/** unorm8x4: skin weights summing to exactly 255 (skinned layout only). */
export const VERTEX_OFFSET_WEIGHTS = 28;

const STATIC_ATTRIBUTES: readonly VertexAttributeLayout[] = [
  { name: 'position', format: 'unorm16x4', offset: VERTEX_OFFSET_POSITION, shaderLocation: 0 },
  { name: 'normalTangent', format: 'snorm16x4', offset: VERTEX_OFFSET_NORMAL_TANGENT, shaderLocation: 1 },
  { name: 'uv', format: 'unorm16x4', offset: VERTEX_OFFSET_UV, shaderLocation: 2 },
];

export const VERTEX_LAYOUTS: { readonly static: VertexLayout; readonly skinned: VertexLayout } = {
  static: { name: 'static', stride: STATIC_VERTEX_STRIDE, attributes: STATIC_ATTRIBUTES },
  skinned: {
    name: 'skinned',
    stride: SKINNED_VERTEX_STRIDE,
    attributes: [
      ...STATIC_ATTRIBUTES,
      { name: 'joints', format: 'uint8x4', offset: VERTEX_OFFSET_JOINTS, shaderLocation: 3 },
      { name: 'weights', format: 'unorm8x4', offset: VERTEX_OFFSET_WEIGHTS, shaderLocation: 4 },
    ],
  },
};

export function vertexStrideOf(layout: VertexLayoutName): number {
  return layout === 'skinned' ? SKINNED_VERTEX_STRIDE : STATIC_VERTEX_STRIDE;
}

/** Meshes with at most this many vertices use uint16 indices (§5). */
export const UINT16_MAX_VERTICES = 65535;

// ---------------------------------------------------------------------------
// Morph targets (ARCHITECTURE.md §5, §8). A 'morph' section holds the deltas of
// one mesh: for target t and vertex v, MORPH_WORDS[attributes] little-endian u32
// words at word (t · vertexCount + v) · words. The words hold snorm16 components
// two per word, low half first, in the order px py pz, then nx ny nz when
// attributes ≥ 2, then tx ty tz when attributes = 3, the last half-word 0 when
// the count is odd. A component decodes as snorm16ToFloat(q) × the target's scale
// for that attribute (TocMorph.scales), which is what WGSL's unpack2x16snorm and
// one multiply compute.

/** u32 words per target and vertex, indexed by TocMorph.attributes (1 position; 2 + normal; 3 + tangent). */
export const MORPH_WORDS: readonly number[] = [0, 2, 3, 5];

/** A delta component → snorm16 over ±scale (0 when the scale is 0), rounded to nearest. */
export function quantizeMorphDelta(value: number, scale: number): number {
  if (!(scale > 0) || !Number.isFinite(scale)) return 0;
  return floatToSnorm16(value / scale);
}

/** What the vertex shader computes from a stored component: max(q / 32767, −1) × scale. */
export function dequantizeMorphDelta(q: number, scale: number): number {
  return snorm16ToFloat(q) * scale;
}

// ---------------------------------------------------------------------------
// Quantisation. These are the exact inverse of what the GPU does when it
// fetches unorm16/snorm16 attributes, so tools and tests can measure error.

export const UNORM16_MAX = 65535;

export const SNORM16_MAX = 32767;

/**
 * Quantises `value` to unorm16 over a range stored as `offset` + `scale`·n,
 * n ∈ [0, 1]. A zero (or non-finite) scale encodes every value as 0.
 */
export function quantizeUnorm16(value: number, offset: number, scale: number): number {
  if (!(scale > 0) || !Number.isFinite(scale)) return 0;
  const q = Math.round(((value - offset) / scale) * UNORM16_MAX);
  return q < 0 ? 0 : q > UNORM16_MAX ? UNORM16_MAX : q;
}

/**
 * quantizeUnorm16 for vertex positions: a value within a rounding error of a half step rounds as the half step does
 * (roundStep), so coincident vertices whose coordinates differ only by rounding noise keep one code and no seam opens.
 */
export function quantizePositionUnorm16(value: number, offset: number, scale: number): number {
  if (!(scale > 0) || !Number.isFinite(scale)) return 0;
  const q = roundStep(((value - offset) / scale) * UNORM16_MAX);
  return q < 0 ? 0 : q > UNORM16_MAX ? UNORM16_MAX : q;
}

/** What the vertex shader computes: offset + scale · (q / 65535). */
export function dequantizeUnorm16(q: number, offset: number, scale: number): number {
  return offset + scale * (q / UNORM16_MAX);
}

export function floatToSnorm16(v: number): number {
  const c = v < -1 ? -1 : v > 1 ? 1 : v;
  return Math.round(c * SNORM16_MAX);
}

/** WebGPU snorm conversion: max(q / 32767, −1). */
export function snorm16ToFloat(q: number): number {
  const v = q / SNORM16_MAX;
  return v < -1 ? -1 : v;
}

export function floatToUnorm8(v: number): number {
  const c = v < 0 ? 0 : v > 1 ? 1 : v;
  return Math.round(c * 255);
}

function signNotZero(v: number): number {
  return v >= 0 ? 1 : -1;
}

/** Any indexable number array (number[], Float32Array, Float64Array …). */
export type NumericOut = { [i: number]: number };

/**
 * Octahedral encoding of a unit vector into [−1, 1]² (Cigolle et al. 2014).
 * A zero vector encodes as +Z.
 */
export function octEncode(x: number, y: number, z: number, out: NumericOut): void {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z);
  if (!(s > 0)) {
    out[0] = 0;
    out[1] = 0;
    return;
  }
  let u = x / s;
  let v = y / s;
  if (z < 0) {
    const pu = (1 - Math.abs(v)) * signNotZero(u);
    const pv = (1 - Math.abs(u)) * signNotZero(v);
    u = pu;
    v = pv;
  }
  out[0] = u;
  out[1] = v;
}

/**
 * Inverse of octEncode, normalised. Same maths as the WGSL decode:
 *   var n = vec3f(e, 1 - abs(e.x) - abs(e.y));
 *   let t = max(-n.z, 0); n.x += select(t, -t, n.x >= 0); n.y += select(t, -t, n.y >= 0);
 *   return normalize(n);
 */
export function octDecode(u: number, v: number, out: NumericOut): void {
  let x = u;
  let y = v;
  const z = 1 - Math.abs(u) - Math.abs(v);
  const t = z < 0 ? -z : 0;
  x += x >= 0 ? -t : t;
  y += y >= 0 ? -t : t;
  const len = Math.sqrt(x * x + y * y + z * z);
  out[0] = x / len;
  out[1] = y / len;
  out[2] = z / len;
}

const octScratch2 = [0, 0];
const octScratch3 = [0, 0, 0];

/**
 * Octahedral snorm16 encoding that picks, among the four floor/ceil
 * candidates, the one whose decoded direction is closest to the input.
 * Writes two int16 values into out[o], out[o + 1].
 */
export function octEncodeSnorm16(x: number, y: number, z: number, out: Int16Array | number[], o: number): void {
  const len = Math.sqrt(x * x + y * y + z * z);
  if (!(len > 0)) {
    out[o] = 0;
    out[o + 1] = 0;
    return;
  }
  const nx = x / len;
  const ny = y / len;
  const nz = z / len;
  octEncode(nx, ny, nz, octScratch2);
  const fu = octScratch2[0] * SNORM16_MAX;
  const fv = octScratch2[1] * SNORM16_MAX;
  const u0 = Math.floor(fu);
  const v0 = Math.floor(fv);
  let bestU = 0;
  let bestV = 0;
  let bestDot = -Infinity;
  // Candidate order (u outer, v inner) and strict '>' match encodeSnorm16 in
  // src/core/math/octahedral.ts, so both produce the same bits for unit input.
  for (let i = 0; i < 4; i++) {
    let qu = u0 + (i >> 1);
    let qv = v0 + (i & 1);
    qu = qu < -SNORM16_MAX ? -SNORM16_MAX : qu > SNORM16_MAX ? SNORM16_MAX : qu;
    qv = qv < -SNORM16_MAX ? -SNORM16_MAX : qv > SNORM16_MAX ? SNORM16_MAX : qv;
    octDecode(snorm16ToFloat(qu), snorm16ToFloat(qv), octScratch3);
    const d = octScratch3[0] * nx + octScratch3[1] * ny + octScratch3[2] * nz;
    if (d > bestDot) {
      bestDot = d;
      bestU = qu;
      bestV = qv;
    }
  }
  out[o] = bestU;
  out[o + 1] = bestV;
}

export function octDecodeSnorm16(qu: number, qv: number, out: NumericOut): void {
  octDecode(snorm16ToFloat(qu), snorm16ToFloat(qv), out);
}

/** Bitangent sign as stored in position.w. */
export function encodeBitangentSign(sign: number): number {
  return sign < 0 ? 0 : UNORM16_MAX;
}

export function decodeBitangentSign(w: number): number {
  return w >= 32768 ? 1 : -1;
}

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3, the zlib/PNG polynomial), slicing-by-8.

let crcTables: Uint32Array | null = null;

function getCrcTables(): Uint32Array {
  if (crcTables) return crcTables;
  const t = new Uint32Array(256 * 8);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  for (let n = 0; n < 256; n++) {
    let c = t[n];
    for (let k = 1; k < 8; k++) {
      c = t[c & 0xff] ^ (c >>> 8);
      t[k * 256 + n] = c >>> 0;
    }
  }
  crcTables = t;
  return t;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  const t = getCrcTables();
  let crc = 0xffffffff;
  let i = start;
  if (LITTLE_ENDIAN) {
    // Bytes up to a 4-byte boundary, then 8 bytes per step read as two little-endian words: two
    // loads instead of eight while verifying streamed sections on the main thread.
    while (i < end && ((bytes.byteOffset + i) & 3) !== 0) crc = t[(crc ^ bytes[i++]) & 0xff] ^ (crc >>> 8);
    const pairs = (end - i) >> 3;
    if (pairs > 0) {
      const w = new Uint32Array(bytes.buffer, bytes.byteOffset + i, pairs * 2);
      for (let k = 0; k < w.length; k += 2) {
        const a = w[k] ^ crc, b = w[k + 1];
        crc =
          t[1792 + (a & 0xff)] ^
          t[1536 + ((a >>> 8) & 0xff)] ^
          t[1280 + ((a >>> 16) & 0xff)] ^
          t[1024 + (a >>> 24)] ^
          t[768 + (b & 0xff)] ^
          t[512 + ((b >>> 8) & 0xff)] ^
          t[256 + ((b >>> 16) & 0xff)] ^
          t[b >>> 24];
      }
      i += pairs * 8;
    }
  } else {
    const end8 = start + ((end - start) & ~7);
    while (i < end8) {
      const a = (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) ^ crc;
      crc =
        t[1792 + (a & 0xff)] ^
        t[1536 + ((a >>> 8) & 0xff)] ^
        t[1280 + ((a >>> 16) & 0xff)] ^
        t[1024 + (a >>> 24)] ^
        t[768 + bytes[i + 4]] ^
        t[512 + bytes[i + 5]] ^
        t[256 + bytes[i + 6]] ^
        t[bytes[i + 7]];
      i += 8;
    }
  }
  while (i < end) crc = t[(crc ^ bytes[i++]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Header

export interface PackHeader {
  version: number;
  tocOffset: number;
  tocLength: number;
  flags: number;
  tocCrc32: number;
}

export function encodePackHeader(h: PackHeader): Uint8Array {
  const bytes = new Uint8Array(PACK_HEADER_BYTES);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, PACK_MAGIC, true);
  dv.setUint32(4, h.version, true);
  dv.setBigUint64(8, BigInt(h.tocOffset), true);
  dv.setUint32(16, h.tocLength, true);
  dv.setUint32(20, h.flags, true);
  dv.setUint32(24, h.tocCrc32 >>> 0, true);
  dv.setUint32(28, crc32(bytes, 0, 28), true);
  return bytes;
}

/** Decodes and validates the 32-byte header (the TOC must follow it directly). */
export function decodePackHeader(bytes: Uint8Array): PackHeader {
  if (bytes.length < PACK_HEADER_BYTES) {
    throw new PackError(`pack: file is ${bytes.length} bytes, shorter than the ${PACK_HEADER_BYTES}-byte header`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, PACK_HEADER_BYTES);
  const magic = dv.getUint32(0, true);
  if (magic !== PACK_MAGIC) {
    const text = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]).replace(/[^\x20-\x7e]/g, '?');
    throw new PackError(`pack: not a Zorza pack (magic '${text}', expected 'ZRZ1')`);
  }
  const headerCrc = dv.getUint32(28, true);
  if (crc32(bytes, 0, 28) !== headerCrc) {
    throw new PackError('pack: header checksum mismatch (the header is corrupt)');
  }
  const version = dv.getUint32(4, true);
  if (version !== PACK_VERSION) {
    throw new PackError(
      `pack: unsupported format version ${version} (this reader supports ${PACK_VERSION}). ` +
      'Repack the source GLB with the same zorzajs release using "npx zorzajs pack model.glb --out model.bin".',
    );
  }
  const tocOffsetBig = dv.getBigUint64(8, true);
  if (tocOffsetBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PackError(`pack: TOC offset ${tocOffsetBig} is out of range`);
  }
  const tocOffset = Number(tocOffsetBig);
  const tocLength = dv.getUint32(16, true);
  const flags = dv.getUint32(20, true);
  const tocCrc32 = dv.getUint32(24, true);
  if ((flags & ~PACK_KNOWN_FLAGS) !== 0) {
    throw new PackError(`pack: unknown header flags 0x${flags.toString(16)}`);
  }
  if (tocOffset !== PACK_HEADER_BYTES) {
    throw new PackError(`pack: TOC offset ${tocOffset} must be ${PACK_HEADER_BYTES} (the TOC follows the header)`);
  }
  if (tocLength === 0 || tocLength > PACK_MAX_TOC_BYTES) {
    throw new PackError(`pack: TOC length ${tocLength} is out of range`);
  }
  return { version, tocOffset, tocLength, flags, tocCrc32 };
}

/** First byte after the stored TOC; sections start at or after it. */
export function tocEndOf(h: PackHeader): number {
  return h.tocOffset + h.tocLength;
}

/** Length of a complete pack file: the end of its last section (or of the padded TOC when it has none). */
export function packFileLength(h: PackHeader, toc: PackToc): number {
  const last = toc.sections[toc.sections.length - 1];
  return last ? last.offset + last.length : alignUp(tocEndOf(h), PACK_SECTION_ALIGN);
}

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

/** A mesh's vertex attribute in the TOC: its values in a 'vertices' section, `size` little-endian float32 a vertex in vertex order. */
export interface TocVertexAttribute {
  name: string;
  size: number;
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
  | 'clearcoat' | 'clearcoatRoughness' | 'clearcoatNormal'
  | 'impostorColor' | 'impostorNormal';
/** Every TextureUsage, in the order of the type. */
export const TEXTURE_USAGES: readonly TextureUsage[] = [
  'baseColor', 'normal', 'occlusion', 'metallicRoughness', 'emissive', 'specular', 'specularColor', 'transmission', 'thickness',
  'clearcoat', 'clearcoatRoughness', 'clearcoatNormal', 'impostorColor', 'impostorNormal',
];
export type TextureColorSpace = 'srgb' | 'linear' | 'both';
export type TextureMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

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

/** Floats per value of a channel with path code `path`: 3 translation or scale, 4 rotation, 2 or 1 a texture transform; `weights` for weights. */
export function clipPathFloats(path: number, weights = 1): number {
  switch (path) {
    case 1: return 4;
    case CLIP_PATH_WEIGHTS: return weights;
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

// ---------------------------------------------------------------------------
// 'reduced-q16' clips: keyframe-reduced, quantised tracks (written by the
// packer's clip compressor, src/anim/compress.ts). Every stored channel has
// its own keys on a uniform frame grid (key time = frame / frameRate), so a
// per-channel cursor advances in O(1). Channels the compressor found equal to
// the rest pose are not stored; constant channels store their value as f32 in
// the channel range and have no keys.

export const CLIP_ENCODING_REDUCED_Q16 = 'reduced-q16';
/** Channel kinds: linear (nlerp for rotations) or step between kept keys, or constant (no keys). */
export const REDUCED_KIND_LINEAR = 0;
export const REDUCED_KIND_STEP = 1;
export const REDUCED_KIND_CONSTANT = 2;
/** Rotations are stored as the three smallest components in 15 bits each, over ±1/√2. */
export const QUAT48_STEPS = 32767;
const QUAT48_RANGE = Math.SQRT1_2;
const QUAT48_SCALE = (2 * QUAT48_RANGE) / QUAT48_STEPS;

export interface ReducedClipFields {
  /** Frames per second of the key grid. */
  frameRate: number;
  /** Frames 0 … frameCount − 1; the last one is at the clip duration. */
  frameCount: number;
  channelJoint: Uint16Array;
  /** 0 translation, 1 rotation, 2 scale. */
  channelPath: Uint8Array;
  /** REDUCED_KIND_LINEAR, REDUCED_KIND_STEP or REDUCED_KIND_CONSTANT. */
  channelKind: Uint8Array;
  /** Keys of each channel (≥ 2 for linear and step, 0 for constant); keys of a channel are consecutive. */
  channelKeyCount: Uint32Array;
  channelFirstKey: Uint32Array;
  /**
   * 6 floats per channel. Keyed translation/scale: offset xyz then scale xyz,
   * value = offset + scale · q / 65535 (rotations: unused, 0). Constant: the
   * value itself (xyz, or xyzw for rotations).
   */
  channelRange: Float32Array;
  /** Frame index of every key, strictly increasing within a channel. */
  keyFrames: Uint16Array;
  /** Three words per key: unorm16 xyz over the channel range, or a smallest-three rotation (quantizeQuat48). */
  keyValues: Uint16Array;
}

/**
 * 'reduced-q16' section, little-endian, byte offsets:
 *   0   u32 channelCount C, u32 keyCount K, u32 frameCount, f32 frameRate
 *   16  channels C × { u32 joint | path << 16 | kind << 24, u32 keyCount, u32 firstKey }
 *   ..  ranges C × 6 f32
 *   ..  keyFrames K × u16, padded to 4 bytes
 *   ..  keyValues 3K × u16, padded to 4 bytes
 */
export function reducedClipSectionLayout(channelCount: number, keyCount: number): {
  channels: number;
  ranges: number;
  keyFrames: number;
  keyValues: number;
  byteLength: number;
} {
  const channels = 16;
  const ranges = channels + 12 * channelCount;
  const keyFrames = ranges + 24 * channelCount;
  const keyValues = keyFrames + alignUp(2 * keyCount, 4);
  return { channels, ranges, keyFrames, keyValues, byteLength: keyValues + alignUp(6 * keyCount, 4) };
}

/**
 * Smallest-three quaternion in 48 bits: the largest component is dropped
 * (made positive by negating the quaternion), the other three are stored in
 * 15 bits each and the dropped index in bit 15 of the first two words.
 */
export function quantizeQuat48(x: number, y: number, z: number, w: number, out: NumericOut, o: number): void {
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z), aw = Math.abs(w);
  let i = 0;
  let m = ax;
  if (ay > m) { m = ay; i = 1; }
  if (az > m) { m = az; i = 2; }
  if (aw > m) { m = aw; i = 3; }
  const sign = (i === 0 ? x : i === 1 ? y : i === 2 ? z : w) < 0 ? -1 : 1;
  const a = (i === 0 ? y : x) * sign;
  const b = (i <= 1 ? z : y) * sign;
  const c = (i <= 2 ? w : z) * sign;
  const d = (i === 0 ? x : i === 1 ? y : i === 2 ? z : w) * sign;
  // Of the eight floor/ceil roundings, keep the one whose decoded quaternion is
  // closest to the input (the dropped component is rebuilt from the others).
  const fa = Math.floor((a + QUAT48_RANGE) / QUAT48_SCALE);
  const fb = Math.floor((b + QUAT48_RANGE) / QUAT48_SCALE);
  const fc = Math.floor((c + QUAT48_RANGE) / QUAT48_SCALE);
  let best = -Infinity, qa = 0, qb = 0, qc = 0;
  for (let k = 0; k < 8; k++) {
    let ka = fa + (k & 1), kb = fb + ((k >> 1) & 1), kc = fc + (k >> 2);
    ka = ka < 0 ? 0 : ka > QUAT48_STEPS ? QUAT48_STEPS : ka;
    kb = kb < 0 ? 0 : kb > QUAT48_STEPS ? QUAT48_STEPS : kb;
    kc = kc < 0 ? 0 : kc > QUAT48_STEPS ? QUAT48_STEPS : kc;
    const va = ka * QUAT48_SCALE - QUAT48_RANGE, vb = kb * QUAT48_SCALE - QUAT48_RANGE, vc = kc * QUAT48_SCALE - QUAT48_RANGE;
    const d2 = 1 - va * va - vb * vb - vc * vc;
    const vd = d2 > 0 ? Math.sqrt(d2) : 0;
    const dot = va * a + vb * b + vc * c + vd * d;
    if (dot > best) { best = dot; qa = ka; qb = kb; qc = kc; }
  }
  out[o] = qa | ((i & 1) << 15);
  out[o + 1] = qb | ((i >> 1) << 15);
  out[o + 2] = qc;
}

/** Inverse of quantizeQuat48; the result is unit length with the dropped component ≥ 0. */
export function dequantizeQuat48(w0: number, w1: number, w2: number, out: NumericOut, o: number): void {
  const i = (w0 >> 15) | ((w1 >> 15) << 1);
  const a = (w0 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
  const b = (w1 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
  const c = (w2 & 0x7fff) * QUAT48_SCALE - QUAT48_RANGE;
  const d2 = 1 - a * a - b * b - c * c;
  const d = d2 > 0 ? Math.sqrt(d2) : 0;
  if (i === 0) { out[o] = d; out[o + 1] = a; out[o + 2] = b; out[o + 3] = c; }
  else if (i === 1) { out[o] = a; out[o + 1] = d; out[o + 2] = b; out[o + 3] = c; }
  else if (i === 2) { out[o] = a; out[o + 1] = b; out[o + 2] = d; out[o + 3] = c; }
  else { out[o] = a; out[o + 1] = b; out[o + 2] = c; out[o + 3] = d; }
}

export function encodeReducedClipSection(f: ReducedClipFields): Uint8Array {
  const c = f.channelJoint.length;
  const k = f.keyFrames.length;
  const l = reducedClipSectionLayout(c, k);
  const bytes = new Uint8Array(l.byteLength);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, c, true);
  dv.setUint32(4, k, true);
  dv.setUint32(8, f.frameCount, true);
  dv.setFloat32(12, f.frameRate, true);
  for (let i = 0; i < c; i++) {
    const o = l.channels + i * 12;
    dv.setUint32(o, f.channelJoint[i] | (f.channelPath[i] << 16) | (f.channelKind[i] << 24), true);
    dv.setUint32(o + 4, f.channelKeyCount[i], true);
    dv.setUint32(o + 8, f.channelFirstKey[i], true);
  }
  for (let i = 0; i < 6 * c; i++) dv.setFloat32(l.ranges + i * 4, f.channelRange[i], true);
  for (let i = 0; i < k; i++) dv.setUint16(l.keyFrames + i * 2, f.keyFrames[i], true);
  for (let i = 0; i < 3 * k; i++) dv.setUint16(l.keyValues + i * 2, f.keyValues[i], true);
  return bytes;
}

/**
 * Parses and validates a 'reduced-q16' section. Arrays are views into `bytes`
 * when it is 4-aligned (pack sections are 8-aligned), copies otherwise.
 */
export function decodeReducedClipSection(bytes: Uint8Array, jointCount: number, what: string): ReducedClipFields {
  const bad = (msg: string): never => {
    throw new PackError(`pack: ${what}: ${msg}`);
  };
  if (bytes.length < 16) bad('section too short');
  const src = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const c = dv.getUint32(0, true);
  const k = dv.getUint32(4, true);
  const frameCount = dv.getUint32(8, true);
  const frameRate = dv.getFloat32(12, true);
  if (c > 1 << 20 || k > 1 << 26) bad('channel or key count out of range');
  const l = reducedClipSectionLayout(c, k);
  if (src.length !== l.byteLength) bad(`section is ${src.length} bytes, expected ${l.byteLength}`);
  if (!(frameCount >= 1 && frameCount <= 65536)) bad(`frame count ${frameCount} out of range`);
  if (!(frameRate > 0 && Number.isFinite(frameRate))) bad(`frame rate ${frameRate} is not positive`);
  const channelJoint = new Uint16Array(c);
  const channelPath = new Uint8Array(c);
  const channelKind = new Uint8Array(c);
  const channelKeyCount = new Uint32Array(c);
  const channelFirstKey = new Uint32Array(c);
  const keyFrames = new Uint16Array(src.buffer, src.byteOffset + l.keyFrames, k);
  for (let i = 0; i < c; i++) {
    const o = l.channels + i * 12;
    const word = dv.getUint32(o, true);
    const joint = word & 0xffff;
    const path = (word >>> 16) & 0xff;
    const kind = word >>> 24;
    const count = dv.getUint32(o + 4, true);
    const first = dv.getUint32(o + 8, true);
    if (joint >= jointCount) bad(`channel ${i} targets joint ${joint} of ${jointCount}`);
    if (path > 2 || kind > 2) bad(`channel ${i} has an invalid path or kind`);
    if (kind === REDUCED_KIND_CONSTANT ? count !== 0 : count < 2) bad(`channel ${i} has ${count} keys for its kind`);
    if (first + count > k) bad(`channel ${i} keys run past the key table`);
    for (let j = first; j < first + count; j++) {
      if (keyFrames[j] >= frameCount) bad(`channel ${i} key frame ${keyFrames[j]} ≥ frame count ${frameCount}`);
      if (j > first && keyFrames[j] <= keyFrames[j - 1]) bad(`channel ${i} key frames do not increase`);
    }
    channelJoint[i] = joint;
    channelPath[i] = path;
    channelKind[i] = kind;
    channelKeyCount[i] = count;
    channelFirstKey[i] = first;
  }
  const channelRange = new Float32Array(src.buffer, src.byteOffset + l.ranges, 6 * c);
  for (let i = 0; i < channelRange.length; i++) if (!Number.isFinite(channelRange[i])) bad('has a non-finite range');
  return {
    frameRate,
    frameCount,
    channelJoint,
    channelPath,
    channelKind,
    channelKeyCount,
    channelFirstKey,
    channelRange,
    keyFrames,
    keyValues: new Uint16Array(src.buffer, src.byteOffset + l.keyValues, 3 * k),
  };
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
  /** Reserved for the scene description (placed instances, lights, probes); empty in v1 packs. */
  nodes: unknown[];
  lights: unknown[];
  probes: unknown[];
}

// ---------------------------------------------------------------------------
// TOC validation: every index and range the reader will trust is checked here.

function fail(path: string, message: string): never {
  throw new PackError(`pack: TOC ${path}: ${message}`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function arr(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) fail(path, 'expected an array');
  return v;
}

function obj(v: unknown, path: string): Record<string, unknown> {
  if (!isObj(v)) fail(path, 'expected an object');
  return v;
}

function int(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    fail(path, `expected an integer in [${min}, ${max}], got ${JSON.stringify(v)}`);
  }
  return v;
}

function fin(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(path, `expected a finite number, got ${JSON.stringify(v)}`);
  return v;
}

function str(v: unknown, path: string): string {
  if (typeof v !== 'string') fail(path, 'expected a string');
  return v;
}

function oneOf<T extends string>(v: unknown, path: string, options: readonly T[]): T {
  if (typeof v !== 'string' || !(options as readonly string[]).includes(v)) {
    fail(path, `expected one of ${options.join(', ')}, got ${JSON.stringify(v)}`);
  }
  return v as T;
}

function vec(v: unknown, path: string, n: number): void {
  const a = arr(v, path);
  if (a.length !== n) fail(path, `expected ${n} numbers`);
  for (let i = 0; i < n; i++) fin(a[i], `${path}[${i}]`);
}

function bool(v: unknown, path: string): void {
  if (typeof v !== 'boolean') fail(path, 'expected a boolean');
}

function idxOrNone(v: unknown, path: string, count: number): void {
  int(v, path, -1, count - 1);
}

function validateTextureRef(v: unknown, path: string, textureCount: number, channel: boolean): void {
  if (v === null) return;
  const r = obj(v, path);
  int(r.texture, `${path}.texture`, 0, textureCount - 1);
  int(r.texCoord, `${path}.texCoord`, 0, 1);
  const s = obj(r.sampler, `${path}.sampler`);
  const modes: readonly AddressMode[] = ['repeat', 'clamp-to-edge', 'mirror-repeat'];
  const filters: readonly FilterMode[] = ['linear', 'nearest'];
  oneOf(s.addressModeU, `${path}.sampler.addressModeU`, modes);
  oneOf(s.addressModeV, `${path}.sampler.addressModeV`, modes);
  oneOf(s.magFilter, `${path}.sampler.magFilter`, filters);
  oneOf(s.minFilter, `${path}.sampler.minFilter`, filters);
  oneOf(s.mipmapFilter, `${path}.sampler.mipmapFilter`, filters);
  bool(s.mipmaps, `${path}.sampler.mipmaps`);
  if (r.transform !== null) {
    const t = obj(r.transform, `${path}.transform`);
    vec(t.offset, `${path}.transform.offset`, 2);
    vec(t.scale, `${path}.transform.scale`, 2);
    fin(t.rotation, `${path}.transform.rotation`);
  }
  if (channel) oneOf(r.channel, `${path}.channel`, ['r', 'g', 'b', 'a'] as const);
}

/**
 * Validates a parsed TOC against itself and the file layout. Sections must
 * start after the stored TOC (`tocEnd`), be 8-aligned, ascend in file order
 * and must not overlap; the streaming reader relies on that order.
 */
export function validatePackToc(value: unknown, tocEnd: number): PackToc {
  const toc = obj(value, 'root');
  if (toc.format !== 'zorza-pack') fail('format', `expected 'zorza-pack', got ${JSON.stringify(toc.format)}`);
  int(toc.version, 'version', PACK_VERSION, PACK_VERSION);
  str(toc.generator, 'generator');

  const sections = arr(toc.sections, 'sections');
  const kinds: readonly SectionKind[] = ['vertices', 'indices', 'image', 'skeleton', 'clip', 'morph', 'volume'];
  let previousEnd = tocEnd;
  for (let i = 0; i < sections.length; i++) {
    const p = `sections[${i}]`;
    const s = obj(sections[i], p);
    const name = str(s.name, `${p}.name`);
    oneOf(s.kind, `${p}.kind`, kinds);
    const offset = int(s.offset, `${p}.offset`, tocEnd, Number.MAX_SAFE_INTEGER - PACK_MAX_SECTION_BYTES);
    const length = int(s.length, `${p}.length`, 0, PACK_MAX_SECTION_BYTES);
    const rawLength = int(s.rawLength, `${p}.rawLength`, 0, PACK_MAX_SECTION_BYTES);
    const codec = oneOf(s.codec, `${p}.codec`, ['raw', 'deflate-raw'] as const);
    int(s.crc32, `${p}.crc32`, 0, 0xffffffff);
    if (offset % PACK_SECTION_ALIGN !== 0) fail(p, `section '${name}' offset ${offset} is not 8-aligned`);
    if (offset < previousEnd) fail(p, `section '${name}' overlaps the TOC or the previous section`);
    if (codec === 'raw' && rawLength !== length) fail(p, `raw section '${name}' has length ${length} ≠ rawLength ${rawLength}`);
    previousEnd = offset + length;
  }
  const sectionCount = sections.length;
  const sectionKind = (i: unknown, path: string, kind: SectionKind): TocSection => {
    const s = sections[int(i, path, 0, sectionCount - 1)] as TocSection;
    if (s.kind !== kind) fail(path, `section ${String(i)} is '${s.kind}', expected '${kind}'`);
    return s;
  };

  const models = arr(toc.models, 'models');
  const meshes = arr(toc.meshes, 'meshes');
  const materials = arr(toc.materials, 'materials');
  const textures = arr(toc.textures, 'textures');
  const skeletons = arr(toc.skeletons, 'skeletons');
  const clips = arr(toc.clips, 'clips');
  if (toc.volumes !== undefined) {
    const names = new Set<string>();
    for (const [i, value] of arr(toc.volumes, 'volumes').entries()) {
      const p = `volumes[${i}]`, v = obj(value, p);
      const name = str(v.name, `${p}.name`);
      if (name.length === 0 || names.has(name)) fail(`${p}.name`, 'must be nonempty and unique');
      names.add(name);
      int(v.model, `${p}.model`, 0, models.length - 1);
      const section = sectionKind(v.section, `${p}.section`, 'volume');
      const width = int(v.width, `${p}.width`, 1, PACK_MAX_SECTION_BYTES);
      const height = int(v.height, `${p}.height`, 1, Math.floor(PACK_MAX_SECTION_BYTES / width));
      const depth = int(v.depth, `${p}.depth`, 1, Math.floor(PACK_MAX_SECTION_BYTES / (width * height)));
      if (v.predictor !== undefined && (v.predictor !== 'z-delta' || section.codec !== 'deflate-raw' || depth < 2)) {
        fail(`${p}.predictor`, 'must be z-delta on a DEFLATE volume with more than one slice');
      }
      if (section.rawLength !== width * height * depth) fail(`${p}.section`, `holds ${section.rawLength} bytes for a ${width} × ${height} × ${depth} R8 grid`);
    }
  }
  arr(toc.nodes, 'nodes');
  arr(toc.lights, 'lights');
  arr(toc.probes, 'probes');

  for (let i = 0; i < models.length; i++) {
    const p = `models[${i}]`;
    const m = obj(models[i], p);
    str(m.name, `${p}.name`);
    str(m.source, `${p}.source`);
    arr(m.meshes, `${p}.meshes`).forEach((v, j) => int(v, `${p}.meshes[${j}]`, 0, meshes.length - 1));
    arr(m.materials, `${p}.materials`).forEach((v, j) => int(v, `${p}.materials[${j}]`, 0, materials.length - 1));
    arr(m.clips, `${p}.clips`).forEach((v, j) => int(v, `${p}.clips[${j}]`, 0, clips.length - 1));
    idxOrNone(m.skeleton, `${p}.skeleton`, skeletons.length);
    vec(m.boundsMin, `${p}.boundsMin`, 3);
    vec(m.boundsMax, `${p}.boundsMax`, 3);
    if (m.impostor !== undefined) {
      const pi = `${p}.impostor`, im = obj(m.impostor, pi);
      oneOf(im.kind, `${pi}.kind`, ['sphere', 'hemisphere'] as const);
      int(im.grid, `${pi}.grid`, 1, 64);
      const tile = int(im.tile, `${pi}.tile`, 4, 512);
      if ((tile & (tile - 1)) !== 0) fail(`${pi}.tile`, `${tile} is not a power of two`);
      for (const [key, usage] of [['color', 'impostorColor'], ['normal', 'impostorNormal']] as const) {
        const t = int(im[key], `${pi}.${key}`, 0, textures.length - 1);
        const used = (textures[t] as { usages?: unknown })?.usages;
        if (!Array.isArray(used) || !used.includes(usage)) fail(`${pi}.${key}`, `texture ${t} is not used as ${usage}`);
      }
      vec(im.center, `${pi}.center`, 3);
      if (!(fin(im.radius, `${pi}.radius`) > 0)) fail(`${pi}.radius`, 'expected a positive radius');
    }
  }

  for (let i = 0; i < meshes.length; i++) {
    const p = `meshes[${i}]`;
    const m = obj(meshes[i], p);
    str(m.name, `${p}.name`);
    int(m.model, `${p}.model`, 0, models.length - 1);
    const layout = oneOf(m.layout, `${p}.layout`, ['static', 'skinned'] as const);
    const stride = int(m.vertexStride, `${p}.vertexStride`, vertexStrideOf(layout), vertexStrideOf(layout));
    const vertexCount = int(m.vertexCount, `${p}.vertexCount`, 0, PACK_MAX_SECTION_BYTES / stride);
    const indexFormat = oneOf(m.indexFormat, `${p}.indexFormat`, ['uint16', 'uint32'] as const);
    const indexSize = indexFormat === 'uint16' ? 2 : 4;
    const indexCount = int(m.indexCount, `${p}.indexCount`, 0, PACK_MAX_SECTION_BYTES / indexSize);
    if (indexCount % 3 !== 0) fail(`${p}.indexCount`, 'not a multiple of 3 (triangle lists only)');
    const vs = sectionKind(m.vertices, `${p}.vertices`, 'vertices');
    if (vs.rawLength !== vertexCount * stride) {
      fail(`${p}.vertices`, `section holds ${vs.rawLength} bytes, expected ${vertexCount} × ${stride}`);
    }
    if (m.secondaryUv !== undefined) {
      const uv = sectionKind(m.secondaryUv, `${p}.secondaryUv`, 'vertices');
      if (uv.rawLength !== vertexCount * 8) fail(`${p}.secondaryUv`, `section holds ${uv.rawLength} bytes, expected ${vertexCount} × 8`);
    }
    if (m.attributes !== undefined) {
      const list = arr(m.attributes, `${p}.attributes`).map((v, j) => {
        const pa = `${p}.attributes[${j}]`, a = obj(v, pa);
        const name = str(a.name, `${pa}.name`), size = int(a.size, `${pa}.size`, 1, 4);
        const section = sectionKind(a.section, `${pa}.section`, 'vertices');
        if (section.rawLength !== vertexCount * size * 4) fail(`${pa}.section`, `holds ${section.rawLength} bytes, expected ${vertexCount} × ${size * 4}`);
        return { name, size };
      });
      if (list.length === 0) fail(`${p}.attributes`, 'is empty (written only for a mesh with attributes)');
      const problem = vertexAttributeListProblem(list);
      if (problem !== null) fail(`${p}.attributes`, problem);
    }
    const is = sectionKind(m.indices, `${p}.indices`, 'indices');
    if (is.rawLength !== alignUp(indexCount * indexSize, 4)) {
      fail(`${p}.indices`, `section holds ${is.rawLength} bytes, expected ${indexCount} × ${indexSize} padded to 4`);
    }
    vec(m.positionOffset, `${p}.positionOffset`, 3);
    vec(m.positionScale, `${p}.positionScale`, 3);
    if (indexFormat === 'uint16' && vertexCount > UINT16_MAX_VERTICES) {
      fail(`${p}.indexFormat`, `uint16 with ${vertexCount} vertices`);
    }
    vec(m.uv0Offset, `${p}.uv0Offset`, 2);
    vec(m.uv0Scale, `${p}.uv0Scale`, 2);
    bool(m.hasUv0, `${p}.hasUv0`);
    bool(m.hasUv1, `${p}.hasUv1`);
    if (m.vertexColors !== undefined) {
      bool(m.vertexColors, `${p}.vertexColors`);
      if (m.vertexColors && m.hasUv1) fail(`${p}.vertexColors`, 'vertex colours and a lightmap UV share uv.zw; hasUv1 must be false');
    }
    vec(m.boundsMin, `${p}.boundsMin`, 3);
    vec(m.boundsMax, `${p}.boundsMax`, 3);
    if (layout === 'skinned') int(m.skeleton, `${p}.skeleton`, 0, skeletons.length - 1);
    else int(m.skeleton, `${p}.skeleton`, -1, -1);
    const subs = arr(m.submeshes, `${p}.submeshes`);
    for (let j = 0; j < subs.length; j++) {
      const sp = `${p}.submeshes[${j}]`;
      const s = obj(subs[j], sp);
      const material = int(s.material, `${sp}.material`, 0, materials.length - 1);
      if (m.secondaryUv === undefined && (materials[material] as TocMaterial | null)?.secondaryUv === true) {
        fail(`${p}.secondaryUv`, `required by submesh ${j}'s material`);
      }
      const first = int(s.firstIndex, `${sp}.firstIndex`, 0, indexCount);
      const count = int(s.indexCount, `${sp}.indexCount`, 0, indexCount - first);
      if (first % 3 !== 0 || count % 3 !== 0) fail(sp, 'index range is not whole triangles');
      vec(s.boundsMin, `${sp}.boundsMin`, 3);
      vec(s.boundsMax, `${sp}.boundsMax`, 3);
    }
    const parts = arr(m.parts, `${p}.parts`);
    for (let j = 0; j < parts.length; j++) {
      const pp = `${p}.parts[${j}]`;
      const part = obj(parts[j], pp);
      str(part.name, `${pp}.name`);
      const sm = subs[int(part.submesh, `${pp}.submesh`, 0, subs.length - 1)] as TocSubmesh;
      const first = int(part.firstIndex, `${pp}.firstIndex`, sm.firstIndex, sm.firstIndex + sm.indexCount);
      int(part.indexCount, `${pp}.indexCount`, 0, sm.firstIndex + sm.indexCount - first);
    }
    if (m.morph !== undefined) {
      const mp = `${p}.morph`;
      const mo = obj(m.morph, mp);
      const targets = int(mo.targets, `${mp}.targets`, 1, 1 << 16);
      const attributes = int(mo.attributes, `${mp}.attributes`, 1, 3);
      const sec = sectionKind(mo.section, `${mp}.section`, 'morph');
      const expected = targets * vertexCount * MORPH_WORDS[attributes] * 4;
      if (sec.rawLength !== expected) fail(`${mp}.section`, `holds ${sec.rawLength} bytes, expected ${targets} × ${vertexCount} × ${MORPH_WORDS[attributes]} words`);
      vec(mo.scales, `${mp}.scales`, 3 * targets);
      vec(mo.weights, `${mp}.weights`, targets);
      if (mo.names !== undefined) {
        const names = arr(mo.names, `${mp}.names`);
        if (names.length !== targets) fail(`${mp}.names`, `has ${names.length} names for ${targets} targets`);
        names.forEach((n, j) => str(n, `${mp}.names[${j}]`));
      }
      const sk = int(mo.skeleton, `${mp}.skeleton`, -1, skeletons.length - 1);
      if (sk >= 0) {
        const weights = (skeletons[sk] as { morphWeights?: unknown }).morphWeights;
        const count = Array.isArray(weights) ? weights.length : 0;
        if (count < targets) fail(`${mp}.skeleton`, `skeleton ${sk} has ${count} morph weights for ${targets} targets`);
        int(mo.firstWeight, `${mp}.firstWeight`, 0, count - targets);
      } else {
        int(mo.firstWeight, `${mp}.firstWeight`, 0, 0);
      }
    }
  }

  for (let i = 0; i < textures.length; i++) {
    const p = `textures[${i}]`;
    const t = obj(textures[i], p);
    str(t.name, `${p}.name`);
    oneOf(t.mimeType, `${p}.mimeType`, ['image/png', 'image/jpeg', 'image/webp'] as const);
    const variants = t.variants === undefined ? [] : arr(t.variants, `${p}.variants`);
    if (t.section === -1) {
      if (variants.length === 0) fail(`${p}.section`, 'is −1 (no image) but the texture has no variants');
    } else sectionKind(t.section, `${p}.section`, 'image');
    int(t.width, `${p}.width`, 0, 1 << 16);
    int(t.height, `${p}.height`, 0, 1 << 16);
    const colorSpace = oneOf(t.colorSpace, `${p}.colorSpace`, ['srgb', 'linear', 'both'] as const);
    const used = arr(t.usages, `${p}.usages`).map((u, j) => oneOf(u, `${p}.usages[${j}]`, TEXTURE_USAGES));
    str(t.hash, `${p}.hash`);
    const formats = new Set<string>();
    // Per family and use, the variant that serves it.
    const serving = new Map<string, string>();
    for (let j = 0; j < variants.length; j++) {
      const pv = `${p}.variants[${j}]`;
      const v = obj(variants[j], pv);
      const f = textureVariantFormat(v.format) ?? fail(`${pv}.format`, `expected a block format (bc7-rgba-unorm, bc7-rgba-unorm-srgb, bc5-rg-unorm, `
        + 'etc2-rgb8unorm, etc2-rgb8unorm-srgb, etc2-rgba8unorm, etc2-rgba8unorm-srgb, eac-rg11unorm, or astc-<W>x<H>-unorm and '
        + `astc-<W>x<H>-unorm-srgb for the footprints 4x4, 5x4, 5x5, 6x5, 6x6, 8x5, 8x6, 8x8, 10x5, 10x6, 10x8, 10x10, 12x10, 12x12), got ${JSON.stringify(v.format)}`);
      const format = v.format as TextureBlockFormat;
      if (formats.has(format)) fail(`${pv}.format`, `${format} is given twice`);
      formats.add(format);
      // A variant serves a use the texture has: sRGB colour unless the texture is linear only, linear data unless it is
      // sRGB only, a normal map's X and Y (the base's or the coat's) when it is one.
      const normalMap = used.includes('normal') || used.includes('clearcoatNormal');
      const uses = f.uses.filter((u) => (u === 'srgb' ? colorSpace !== 'linear' : u === 'linear' ? colorSpace !== 'srgb' : normalMap));
      if (uses.length === 0) fail(`${pv}.format`, `${format} does not serve a texture used as ${used.join(', ')}`);
      for (const u of uses) {
        const other = serving.get(`${f.family} ${u}`);
        if (other !== undefined) fail(`${pv}.format`, `${format} and ${other} both serve its ${u} use; a family has one variant per use`);
        serving.set(`${f.family} ${u}`, format);
      }
      const section = sectionKind(v.section, `${pv}.section`, 'image');
      const bw = f.blockWidth, bh = f.blockHeight;
      const width = int(v.width, `${pv}.width`, bw, 1 << 16), height = int(v.height, `${pv}.height`, bh, 1 << 16);
      if (width % bw !== 0 || height % bh !== 0) fail(pv, `level 0 is ${width} × ${height}, not a whole number of ${bw} × ${bh} blocks`);
      const levels = arr(v.levels, `${pv}.levels`);
      const most = textureLevelCount(width, height);
      if (levels.length < 1 || levels.length > most) fail(`${pv}.levels`, `has ${levels.length} levels; a ${width} × ${height} texture has 1 to ${most}`);
      let end = 0;
      for (let k = 0; k < levels.length; k++) {
        const pl = `${pv}.levels[${k}]`;
        const l = obj(levels[k], pl);
        const offset = int(l.offset, `${pl}.offset`, end, section.rawLength);
        const length = int(l.length, `${pl}.length`, 0, section.rawLength);
        const w = Math.max(1, width >> k), h = Math.max(1, height >> k), want = textureLevelBytes(format, w, h);
        if (length !== want) fail(pl, `holds ${length} bytes; a ${w} × ${h} level of ${format} takes ${want}`);
        if (offset + length > section.rawLength) fail(pl, `runs to byte ${offset + length} of a section of ${section.rawLength}`);
        end = offset + length;
      }
    }
  }

  for (let i = 0; i < materials.length; i++) {
    const p = `materials[${i}]`;
    const m = obj(materials[i], p);
    str(m.name, `${p}.name`);
    int(m.model, `${p}.model`, 0, models.length - 1);
    oneOf(m.alphaMode, `${p}.alphaMode`, ['opaque', 'mask', 'blend'] as const);
    fin(m.alphaCutoff, `${p}.alphaCutoff`);
    bool(m.doubleSided, `${p}.doubleSided`);
    bool(m.unlit, `${p}.unlit`);
    vec(m.baseColorFactor, `${p}.baseColorFactor`, 4);
    fin(m.metallicFactor, `${p}.metallicFactor`);
    fin(m.roughnessFactor, `${p}.roughnessFactor`);
    vec(m.emissiveFactor, `${p}.emissiveFactor`, 3);
    fin(m.emissiveStrength, `${p}.emissiveStrength`);
    fin(m.normalScale, `${p}.normalScale`);
    fin(m.occlusionStrength, `${p}.occlusionStrength`);
    validateTextureRef(m.baseColorTexture, `${p}.baseColorTexture`, textures.length, false);
    validateTextureRef(m.normalTexture, `${p}.normalTexture`, textures.length, false);
    validateTextureRef(m.emissiveTexture, `${p}.emissiveTexture`, textures.length, false);
    validateTextureRef(m.occlusion, `${p}.occlusion`, textures.length, true);
    validateTextureRef(m.roughness, `${p}.roughness`, textures.length, true);
    validateTextureRef(m.metallic, `${p}.metallic`, textures.length, true);
    bool(m.ormPacked, `${p}.ormPacked`);
    if (m.specular !== undefined) {
      const s = obj(m.specular, `${p}.specular`);
      fin(s.factor, `${p}.specular.factor`);
      vec(s.colorFactor, `${p}.specular.colorFactor`, 3);
      validateTextureRef(s.texture, `${p}.specular.texture`, textures.length, false);
      validateTextureRef(s.colorTexture, `${p}.specular.colorTexture`, textures.length, false);
    }
    if (m.ior !== undefined) {
      const ior = fin(m.ior, `${p}.ior`);
      if (ior !== 0 && ior < 1) fail(`${p}.ior`, 'expected zero or at least one');
    }
    if (m.glass !== undefined) {
      const pGlass = `${p}.glass`, g = obj(m.glass, pGlass);
      const transmission = fin(g.transmissionFactor, `${pGlass}.transmissionFactor`);
      if (transmission < 0 || transmission > 1) fail(`${pGlass}.transmissionFactor`, 'expected [0, 1]');
      if (fin(g.thicknessFactor, `${pGlass}.thicknessFactor`) < 0) fail(`${pGlass}.thicknessFactor`, 'expected zero or greater');
      if (g.dispersion !== undefined && fin(g.dispersion, `${pGlass}.dispersion`) < 0) {
        fail(`${pGlass}.dispersion`, 'expected zero or greater');
      }
      if (g.attenuationDistance !== undefined && fin(g.attenuationDistance, `${pGlass}.attenuationDistance`) <= 0) {
        fail(`${pGlass}.attenuationDistance`, 'expected positive distance');
      }
      if (g.thicknessScale !== undefined) {
        vec(g.thicknessScale, `${pGlass}.thicknessScale`, 3);
        if ((g.thicknessScale as number[]).some(scale => scale < 0)) fail(`${pGlass}.thicknessScale`, 'expected non-negative lengths');
      }
      vec(g.attenuationColor, `${pGlass}.attenuationColor`, 3);
      if ((g.attenuationColor as number[]).some(c => c < 0 || c > 1)) fail(`${pGlass}.attenuationColor`, 'expected RGB in [0, 1]');
      validateTextureRef(g.transmissionTexture, `${pGlass}.transmissionTexture`, textures.length, false);
      validateTextureRef(g.thicknessTexture, `${pGlass}.thicknessTexture`, textures.length, false);
    }
    if (m.clearcoat !== undefined) {
      const pCoat = `${p}.clearcoat`, c = obj(m.clearcoat, pCoat);
      const factor = fin(c.factor, `${pCoat}.factor`);
      if (!(factor > 0 && factor <= 1)) fail(`${pCoat}.factor`, 'expected (0, 1]: a material without a coat has no clearcoat entry');
      const roughness = fin(c.roughnessFactor, `${pCoat}.roughnessFactor`);
      if (roughness < 0 || roughness > 1) fail(`${pCoat}.roughnessFactor`, 'expected [0, 1]');
      fin(c.normalScale, `${pCoat}.normalScale`);
      validateTextureRef(c.texture, `${pCoat}.texture`, textures.length, false);
      validateTextureRef(c.roughnessTexture, `${pCoat}.roughnessTexture`, textures.length, false);
      validateTextureRef(c.normalTexture, `${pCoat}.normalTexture`, textures.length, false);
    }
    if (m.secondaryUv !== undefined && m.secondaryUv !== true) fail(`${p}.secondaryUv`, 'expected true');
    if (m.uvBake !== undefined) {
      const b = obj(m.uvBake, `${p}.uvBake`);
      int(b.texCoord, `${p}.uvBake.texCoord`, 0, 1);
      vec(b.matrix, `${p}.uvBake.matrix`, 4);
    }
  }

  for (let i = 0; i < skeletons.length; i++) {
    const p = `skeletons[${i}]`;
    const s = obj(skeletons[i], p);
    str(s.name, `${p}.name`);
    int(s.model, `${p}.model`, 0, models.length - 1);
    const jointCount = int(s.jointCount, `${p}.jointCount`, 1, 256);
    const names = arr(s.names, `${p}.names`);
    const parents = arr(s.parents, `${p}.parents`);
    if (names.length !== jointCount || parents.length !== jointCount) fail(p, 'names/parents length ≠ jointCount');
    names.forEach((n, j) => str(n, `${p}.names[${j}]`));
    parents.forEach((v, j) => int(v, `${p}.parents[${j}]`, -1, j - 1));
    const sec = sectionKind(s.section, `${p}.section`, 'skeleton');
    if (sec.rawLength !== skeletonSectionLayout(jointCount).floatCount * 4) {
      fail(`${p}.section`, `holds ${sec.rawLength} bytes, expected ${skeletonSectionLayout(jointCount).floatCount * 4}`);
    }
    if (s.morphWeights !== undefined) {
      const w = arr(s.morphWeights, `${p}.morphWeights`);
      if (w.length < 1 || w.length > 1 << 16) fail(`${p}.morphWeights`, `has ${w.length} weights`);
      vec(w, `${p}.morphWeights`, w.length);
    }
  }

  // Selected nodes, checked once the joint counts of the skeletons they name are.
  for (let i = 0; i < models.length; i++) {
    const m = models[i] as Record<string, unknown>;
    if (m.nodes === undefined) continue;
    const p = `models[${i}].nodes`;
    const list = arr(m.nodes, p);
    if (list.length === 0) fail(p, 'is empty; a model without selected nodes leaves it out');
    if (m.skeleton === -1) fail(p, 'selects nodes in a model without a skeleton');
    const jointCount = (skeletons[m.skeleton as number] as TocSkeleton).jointCount;
    const sources = new Set<number>();
    list.forEach((v, j) => {
      const e = obj(v, `${p}[${j}]`);
      str(e.name, `${p}[${j}].name`);
      const source = int(e.source, `${p}[${j}].source`, 0, Number.MAX_SAFE_INTEGER);
      int(e.joint, `${p}[${j}].joint`, 0, jointCount - 1);
      if (sources.has(source)) fail(`${p}[${j}].source`, `node ${source} is selected twice`);
      sources.add(source);
    });
  }

  for (let i = 0; i < models.length; i++) {
    const m = models[i] as Record<string, unknown>;
    if (m.lines === undefined) continue;
    const p = `models[${i}].lines`;
    const list = arr(m.lines, p);
    if (list.length === 0) fail(p, 'is empty; a model without points or lines leaves it out');
    list.forEach((v, j) => {
      const pl = `${p}[${j}]`, e = obj(v, pl);
      str(e.name, `${pl}.name`);
      const kind = oneOf(e.kind, `${pl}.kind`, ['points', 'segments', 'strip'] as const);
      const vertexCount = int(e.vertexCount, `${pl}.vertexCount`, 1, PACK_MAX_SECTION_BYTES / 16);
      const positions = sectionKind(e.positions, `${pl}.positions`, 'vertices');
      if (positions.rawLength !== vertexCount * 12) fail(`${pl}.positions`, `holds ${positions.rawLength} bytes; ${vertexCount} vertices of x, y, z take ${vertexCount * 12}`);
      if (e.colors !== -1) {
        const colors = sectionKind(e.colors, `${pl}.colors`, 'vertices');
        if (colors.rawLength !== vertexCount * 16) fail(`${pl}.colors`, `holds ${colors.rawLength} bytes; ${vertexCount} colours of r, g, b, a take ${vertexCount * 16}`);
      }
      const indexCount = int(e.indexCount, `${pl}.indexCount`, 0, PACK_MAX_SECTION_BYTES / 4);
      if (e.indices === -1) {
        if (indexCount !== 0) fail(`${pl}.indexCount`, 'is not 0 for a set without indices');
      } else {
        const indices = sectionKind(e.indices, `${pl}.indices`, 'indices');
        if (indexCount === 0 || indices.rawLength !== indexCount * 4) fail(`${pl}.indices`, `holds ${indices.rawLength} bytes for ${indexCount} uint32 indices`);
      }
      const drawn = e.indices === -1 ? vertexCount : indexCount;
      if (kind === 'segments' && drawn % 2 !== 0) fail(pl, `is a segment list of ${drawn} entries, not pairs`);
      if (kind !== 'points' && drawn < 2) fail(pl, `is a ${kind === 'strip' ? 'strip' : 'segment list'} of ${drawn} entry`);
      vec(e.boundsMin, `${pl}.boundsMin`, 3);
      vec(e.boundsMax, `${pl}.boundsMax`, 3);
    });
  }

  for (let i = 0; i < clips.length; i++) {
    const p = `clips[${i}]`;
    const c = obj(clips[i], p);
    str(c.name, `${p}.name`);
    const model = int(c.model, `${p}.model`, 0, models.length - 1);
    const skeleton = int(c.skeleton, `${p}.skeleton`, -1, skeletons.length - 1);
    if (c.targets !== undefined) {
      const targets = arr(c.targets, `${p}.targets`);
      const materialCount = (models[model] as { materials?: unknown[] }).materials?.length ?? 0;
      for (let k = 0; k < targets.length; k++) {
        const t = obj(targets[k], `${p}.targets[${k}]`);
        int(t.material, `${p}.targets[${k}].material`, 0, materialCount - 1);
        if (!(TOC_TARGET_SLOTS as readonly unknown[]).includes(t.slot)) fail(`${p}.targets[${k}].slot`, `is not one of ${TOC_TARGET_SLOTS.join(', ')}`);
      }
      if (c.encoding !== CLIP_ENCODING_SAMPLED_F32) fail(`${p}.encoding`, `a clip with material targets is '${CLIP_ENCODING_SAMPLED_F32}'`);
    } else if (skeleton === -1) {
      fail(`${p}.skeleton`, 'is −1 on a clip without material targets');
    }
    fin(c.duration, `${p}.duration`);
    str(c.encoding, `${p}.encoding`);
    const sec = sectionKind(c.section, `${p}.section`, 'clip');
    const channelCount = int(c.channelCount, `${p}.channelCount`, 0, 1 << 20);
    const trackCount = int(c.trackCount, `${p}.trackCount`, 0, 1 << 20);
    if (c.encoding === CLIP_ENCODING_SAMPLED_F32 && sec.rawLength < clipSectionLayout(trackCount, channelCount).dataByteOffset) {
      fail(`${p}.section`, 'too short for its track and channel tables');
    }
    if (c.encoding === CLIP_ENCODING_REDUCED_Q16 && sec.rawLength < reducedClipSectionLayout(channelCount, 0).keyFrames) {
      fail(`${p}.section`, 'too short for its channel tables');
    }
  }

  return toc as unknown as PackToc;
}

export function parsePackToc(bytes: Uint8Array, tocEnd: number): PackToc {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (e) {
    throw new PackError(`pack: TOC is not valid UTF-8 JSON (${(e as Error).message})`);
  }
  return validatePackToc(value, tocEnd);
}
