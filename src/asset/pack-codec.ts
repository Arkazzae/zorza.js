// The bit-exact part of the pack format, re-exported by pack-format.ts: constants, PackError, vertex layouts, the
// morph and vertex quantisers, CRC-32 and the header. The packer (src/pack/) writes with it and the reader
// (src/asset/pack-reader.ts) decodes with it, and both must agree bit for bit.

import { ERRORS_LINK } from '../core/errors-link.ts';
import { fromSnorm16, toSnorm16 } from '../core/math/octahedral.ts';
import { roundStep } from '../core/math/round-step.ts';
import type { PackToc } from './pack-toc.ts';

export const PACK_MAGIC = 0x315a525a; // bytes 'Z' 'R' 'Z' '1' read as a little-endian u32
export const PACK_VERSION = 1;
export const PACK_HEADER_BYTES = 32;
export const PACK_SECTION_ALIGN = 8;
/**
 * Header flag: the stored TOC is a u32 (its JSON's length in bytes) followed by that JSON deflate-raw. Readers before
 * 0.9.0 know no flag and refuse such a pack by its flags.
 */
export const PACK_FLAG_DEFLATE_TOC = 1;
/** Every header flag this reader knows; any other set bit is rejected. */
const PACK_KNOWN_FLAGS = PACK_FLAG_DEFLATE_TOC;
/** Upper bound for the decoded TOC; the TOC holds metadata only, so anything larger is corrupt. */
export const PACK_MAX_TOC_BYTES = 64 * 1024 * 1024;
/**
 * The most JSON a compressed TOC of `storedLength` bytes may inflate to: any up to its first MiB, then 200 times its
 * size (tables of 4000 near-copies of every entry reach 53, DEFLATE's end is 1032). The writer stores a TOC past it
 * plain.
 */
export const mostTocBytes = (storedLength: number): number => (1 << 20) + 200 * storedLength;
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
  return toSnorm16(v);
}

/** WebGPU snorm conversion: max(q / 32767, −1). */
export function snorm16ToFloat(q: number): number {
  return fromSnorm16(q);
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
