// Builds one pack mesh from primitive instances: tangents, quantisation to
// the §5 vertex layouts, welding, degenerate-triangle removal, vertex cache
// order, first-use vertex order, and submesh assembly with uint16 indices
// whenever every draw range fits.

import {
  MORPH_WORDS,
  UINT16_MAX_VERTICES,
  VERTEX_OFFSET_COLOR,
  alignUp,
  decodeBitangentSign,
  dequantizeMorphDelta,
  dequantizeUnorm16,
  octDecodeSnorm16,
  quantizeMorphDelta,
  vertexStrideOf,
} from '../asset/pack-format.ts';
import type { TocPart, TocSubmesh, TocVariantMapping, Vec2, Vec3, VertexLayoutName } from '../asset/pack-format.ts';
import {
  MORPH_FLOATS, customSignature, generateTangents, normalizeSourceTangents, quantRangesOf, quantizeStreams,
} from '../asset/vertex-streams.ts';
import type { QuantRanges, VertexStreams } from '../asset/vertex-streams.ts';
import { onGrid, positionGrid } from '../asset/position-grid.ts';
import { emptyErrors, measureQuantization, type QuantErrors } from './quant-errors.ts';
import { fail } from '../core/assert.ts';
import type { SourcePrimitive } from './primitives.ts';
import { acmr, optimizeVertexCache, reorderVerticesFirstUse } from './vcache.ts';

/** The lightmap UV is stored as plain unorm16 over [0, 1] (the renderer applies the atlas placement). */
const UV1_OFFSET: Vec2 = [0, 0];
const UV1_SCALE: Vec2 = [1, 1];

/**
 * Merges vertices whose complete vertex records are byte-identical. Vertices
 * that differ in any byte (any attribute after quantisation) are never merged.
 */
export function weldVertices(
  bytes: Uint8Array,
  stride: number,
  indices: Uint32Array,
): { vertices: Uint8Array; indices: Uint32Array; vertexCount: number } {
  const n = bytes.length / stride;
  const words = stride / 4;
  const src = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  let size = 1;
  while (size < n * 2) size <<= 1;
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1); // unique vertex index
  const uniqueSource = new Uint32Array(n); // source vertex of each unique vertex
  const remap = new Uint32Array(n);
  let unique = 0;
  for (let v = 0; v < n; v++) {
    let h = 2166136261;
    for (let w = 0; w < words; w++) h = Math.imul(h ^ src[v * words + w], 16777619);
    h ^= h >>> 15;
    let slot = h & mask;
    for (;;) {
      const u = table[slot];
      if (u < 0) {
        table[slot] = unique;
        uniqueSource[unique] = v;
        remap[v] = unique++;
        break;
      }
      const a = uniqueSource[u] * words;
      let same = true;
      for (let w = 0; w < words; w++) {
        if (src[a + w] !== src[v * words + w]) {
          same = false;
          break;
        }
      }
      if (same) {
        remap[v] = u;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
  const vertices = new Uint8Array(unique * stride);
  for (let u = 0; u < unique; u++) {
    const from = uniqueSource[u] * stride;
    vertices.set(bytes.subarray(from, from + stride), u * stride);
  }
  const out = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) out[i] = remap[indices[i]];
  return { vertices, indices: out, vertexCount: unique };
}

/**
 * Drops triangles that repeat a vertex or have zero area in the quantised
 * position grid (exact integer test). With `zeroArea` false only the first
 * kind goes: a morph target can open a triangle that is flat at rest.
 */
export function removeDegenerateTriangles(
  vertices: Uint8Array,
  stride: number,
  indices: Uint32Array,
  zeroArea = true,
): { indices: Uint32Array; removed: number } {
  const dv = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength);
  const keep: number[] = [];
  const p = (v: number, c: number): number => dv.getUint16(v * stride + c * 2, true);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    if (a === b || b === c || a === c) continue;
    if (!zeroArea) {
      keep.push(a, b, c);
      continue;
    }
    const ux = p(b, 0) - p(a, 0), uy = p(b, 1) - p(a, 1), uz = p(b, 2) - p(a, 2);
    const vx = p(c, 0) - p(a, 0), vy = p(c, 1) - p(a, 1), vz = p(c, 2) - p(a, 2);
    if (uy * vz - uz * vy === 0 && uz * vx - ux * vz === 0 && ux * vy - uy * vx === 0) continue;
    keep.push(a, b, c);
  }
  return { indices: Uint32Array.from(keep), removed: (indices.length - keep.length) / 3 };
}

export interface PartInput {
  prim: SourcePrimitive;
  variantMappings?: TocVariantMapping[];
  /** Pack material index. */
  material: number;
  /** The material samples a normal map, so the tangent basis matters. */
  normalMapped: boolean;
  /** The part is one expanded EXT_mesh_gpu_instancing instance; only counted, never treated differently. */
  instanced?: boolean;
  /** Which node and instance an expanded copy is (TocPart.node, instance). */
  source?: PartSource;
  /** The part follows a joint that clips move (rigid node animation); only counted. */
  moving?: boolean;
}

/** The glTF node with EXT_mesh_gpu_instancing and the instance of it that a part is. */
export interface PartSource {
  node: number;
  instance: number;
}

/** What the expanded instances of a mesh add to the pack, measured on the bytes that are written. */
export interface InstancedShare {
  /** Parts kept (an instance whose triangles all collapsed leaves none). */
  parts: number;
  vertices: number;
  triangles: number;
  /** Vertex and index bytes before compression. */
  bytes: number;
  /** Bytes of their `parts` entries in the TOC JSON, which is stored uncompressed. */
  tocBytes: number;
}

export interface MeshBuildStats {
  parts: number;
  srcVertices: number;
  srcTriangles: number;
  /** Vertices entering the welder (after flat-normal unwelding and tangent splits). */
  preWeldVertices: number;
  vertices: number;
  triangles: number;
  degenerate: number;
  acmrBefore: number;
  acmrAfter: number;
  tangents: { source: number; generated: number; arbitrary: number; split: number };
  errors: QuantErrors;
  flatNormalParts: number;
  fixedNormals: number;
  unweightedVertices: number;
  droppedInfluences: number;
  instanced: InstancedShare;
  /** Vertices (after welding) of parts that follow a moving joint of a skeleton made from animated nodes. */
  movingVertices: number;
  /**
   * Morph targets: how many, what they store (TocMorph.attributes), the largest position delta error after
   * quantisation (model units) and the bytes of the deltas sections. null for a mesh without targets.
   */
  morph: { targets: number; attributes: number; positionError: number; bytes: number } | null;
}

/** What TocMorph records about a built mesh's targets besides its section. */
export interface BuiltMorph {
  targets: number;
  attributes: number;
  /** Three per target: the scale of its position, normal and tangent deltas (shared by every chunk). */
  scales: number[];
}

export interface BuildMeshOptions {
  /**
   * Two per target: the lowest and highest weight it can be drawn with (default 0 and 1). The bounds of a
   * mesh with morph targets cover every vertex moved by every target anywhere in its range.
   */
  weightRanges?: ArrayLike<number>;
  /** PackInput.positionStep, a power of two already checked; a skinned mesh ignores it. */
  positionStep?: number;
}


/** One GPU mesh: one vertex buffer, one index buffer, absolute indices. */
export interface BuiltChunk {
  vertexBytes: Uint8Array;
  secondaryUv: Uint8Array | null;
  /** One per BuiltMesh.attributes, in order: its float32 values, little-endian, `size` a vertex. */
  attributes: Uint8Array[];
  vertexCount: number;
  indexBytes: Uint8Array;
  indexCount: number;
  indexFormat: 'uint16' | 'uint32';
  /** Box of the vertices, and with morph targets of every shape their weight ranges give (submeshes alike). */
  boundsMin: Vec3;
  boundsMax: Vec3;
  /** Box of the vertices at rest (no morph target applied): boundsMin/boundsMax without morph targets. */
  restMin: Vec3;
  restMax: Vec3;
  submeshes: TocSubmesh[];
  parts: TocPart[];
  variantBindings?: { part: number; mappings: TocVariantMapping[] }[];
  /** The 'morph' section (MORPH_WORDS layout, target-major); null without morph targets. */
  morphBytes: Uint8Array | null;
  /** Per vertex, the lowest and highest offsets (xyz, xyz) its targets add over their weight ranges; null without. */
  morphExtents: Float64Array | null;
}

export interface BuiltMesh {
  layout: VertexLayoutName;
  vertexStride: number;
  /** Shared by every chunk, so seams between chunks dequantise identically. */
  ranges: QuantRanges;
  /** The step the ranges are a grid of (position-grid.ts), when one was asked for. */
  positionStep?: number;
  hasUv0: boolean;
  hasUv1: boolean;
  /** A part has COLOR_0: uv.zw holds vertex colours in every vertex (VERTEX_OFFSET_COLOR), and hasUv1 is false. */
  hasColor: boolean;
  /** The parts' morph targets (every part of a mesh with targets has the same ones); null without. */
  morph: BuiltMorph | null;
  /** The parts' vertex attributes (every part of a mesh has the same ones, TocMesh.attributes); empty without. */
  attributes: { name: string; size: number }[];
  /**
   * More than one chunk when the group has over 65 535 vertices: parts are
   * split greedily (in material order) so each chunk keeps uint16 indices.
   */
  chunks: BuiltChunk[];
  stats: MeshBuildStats;
}

interface PreparedPart {
  name: string;
  variantMappings?: TocVariantMapping[];
  source?: PartSource;
  material: number;
  vertices: Uint8Array;
  secondaryUv: Uint8Array | null;
  /** Its vertex attributes, every one of a vertex together (ATTRIBUTES' sizes × 4 bytes a vertex); null without. */
  custom: Uint8Array | null;
  vertexCount: number;
  indices: Uint32Array;
  boundsMin: Vec3;
  boundsMax: Vec3;
  restMin: Vec3;
  restMax: Vec3;
  instanced: boolean;
  /** Quantised morph deltas, vertex-major (per vertex, every target's entry); null without targets. */
  morph: Uint8Array | null;
}

/** Morph layout of a group: target count, attributes and bytes of one target's entry for one vertex. */
interface MorphLayout {
  targets: number;
  attributes: number;
  entry: number;
  scales: Float64Array;
  ranges: Float64Array;
}

/**
 * Quantises a part's morph deltas into its welding records: per vertex, one MORPH_WORDS entry per target
 * (snorm16 components, two per word, low half first, as the 'morph' section stores them). Returns the
 * largest position error through the encoding as well.
 */
function quantizeMorph(s: VertexStreams, l: MorphLayout): { bytes: Uint8Array; error: number } {
  const m = s.morph as NonNullable<VertexStreams['morph']>;
  const T = l.targets, comps = l.attributes * 3;
  const out = new Uint8Array(s.count * T * l.entry);
  const dv = new DataView(out.buffer);
  let error = 0;
  for (let v = 0; v < s.count; v++) {
    for (let t = 0; t < T; t++) {
      const o = (v * T + t) * l.entry, src = (v * T + t) * MORPH_FLOATS;
      for (let c = 0; c < comps; c++) {
        const scale = l.scales[t * 3 + ((c / 3) | 0)];
        const q = quantizeMorphDelta(m.data[src + c], scale);
        dv.setInt16(o + c * 2, q, true);
        if (c < 3) error = Math.max(error, Math.abs(dequantizeMorphDelta(q, scale) - m.data[src + c]));
      }
    }
  }
  return { bytes: out, error };
}

/** One record per vertex: `a`'s `sa` bytes then `b`'s `sb` bytes (both multiples of 4, so welding reads words). */
function joinRecords(a: Uint8Array, sa: number, b: Uint8Array, sb: number, count: number): Uint8Array {
  const out = new Uint8Array(count * (sa + sb));
  for (let v = 0; v < count; v++) {
    out.set(a.subarray(v * sa, v * sa + sa), v * (sa + sb));
    out.set(b.subarray(v * sb, v * sb + sb), v * (sa + sb) + sa);
  }
  return out;
}

function splitRecords(r: Uint8Array, sa: number, sb: number, count: number): [Uint8Array, Uint8Array] {
  const a = new Uint8Array(count * sa), b = new Uint8Array(count * sb);
  for (let v = 0; v < count; v++) {
    a.set(r.subarray(v * (sa + sb), v * (sa + sb) + sa), v * sa);
    b.set(r.subarray(v * (sa + sb) + sa, (v + 1) * (sa + sb)), v * sb);
  }
  return [a, b];
}

/**
 * Per vertex of a 'morph' section, the lowest and highest offset (xyz, then xyz) its targets add, each
 * target anywhere in its weight range [lo, hi] (2 per target, lo ≤ 0 ≤ hi): Σ min(lo·d, hi·d) and
 * Σ max(lo·d, hi·d) of the deltas as the vertex shader decodes them.
 */
export function morphExtents(
  section: Uint8Array, vertexCount: number, targets: number, attributes: number, scales: ArrayLike<number>, ranges: ArrayLike<number>,
): Float64Array {
  const out = new Float64Array(vertexCount * 6);
  const dv = new DataView(section.buffer, section.byteOffset, section.byteLength);
  const entry = MORPH_WORDS[attributes] * 4;
  for (let t = 0; t < targets; t++) {
    const lo = ranges[t * 2], hi = ranges[t * 2 + 1], s = scales[t * 3];
    for (let v = 0; v < vertexCount; v++) {
      const o = (t * vertexCount + v) * entry;
      for (let c = 0; c < 3; c++) {
        const d = dequantizeMorphDelta(dv.getInt16(o + c * 2, true), s);
        const a = lo * d, b = hi * d;
        out[v * 6 + c] += a < b ? a : b;
        out[v * 6 + 3 + c] += a < b ? b : a;
      }
    }
  }
  return out;
}

/** morphExtents of a part's source vertices, through the same encoding the section will hold. */
function sourceMorphExtents(s: VertexStreams, l: MorphLayout): Float64Array {
  const m = s.morph as NonNullable<VertexStreams['morph']>;
  const T = l.targets;
  const out = new Float64Array(s.count * 6);
  for (let v = 0; v < s.count; v++) {
    for (let t = 0; t < T; t++) {
      const lo = l.ranges[t * 2], hi = l.ranges[t * 2 + 1], scale = l.scales[t * 3];
      for (let c = 0; c < 3; c++) {
        const d = dequantizeMorphDelta(quantizeMorphDelta(m.data[(v * T + t) * MORPH_FLOATS + c], scale), scale);
        const a = lo * d, b = hi * d;
        out[v * 6 + c] += a < b ? a : b;
        out[v * 6 + 3 + c] += a < b ? b : a;
      }
    }
  }
  return out;
}

/**
 * What a submesh can hold: one default material and one choice per material variant. An object switches materials
 * per submesh (Scene.setMaterial), so parts that differ under any variant draw apart. Without variants it is the material.
 */
function drawKey(p: PreparedPart): number | string {
  const mapped: [variant: number, material: number][] = [];
  for (const m of p.variantMappings ?? []) if (m.material !== p.material) for (const v of m.variants) mapped.push([v, m.material]);
  return mapped.length === 0 ? p.material : `${p.material}|${mapped.sort((a, b) => a[0] - b[0]).join(';')}`;
}

function assembleChunk(parts: PreparedPart[], stride: number, morph: MorphLayout | null, attributes: readonly { size: number }[]): BuiltChunk {
  const vertexCount = parts.reduce((n, p) => n + p.vertexCount, 0);
  const indexCount = parts.reduce((n, p) => n + p.indices.length, 0);
  const indexFormat: 'uint16' | 'uint32' = vertexCount <= UINT16_MAX_VERTICES ? 'uint16' : 'uint32';
  const indexSize = indexFormat === 'uint16' ? 2 : 4;
  const vertexBytes = new Uint8Array(vertexCount * stride);
  const secondaryUv = parts.some(p => p.secondaryUv) ? new Uint8Array(vertexCount * 8) : null;
  const customStride = attributes.reduce((n, a) => n + a.size * 4, 0);
  const attributeBytes = attributes.map((a) => new Uint8Array(vertexCount * a.size * 4));
  const indexBytes = new Uint8Array(alignUp(indexCount * indexSize, 4));
  const idv = new DataView(indexBytes.buffer);
  const submeshes: TocSubmesh[] = [];
  const tocParts: TocPart[] = [];
  let variantBindings: BuiltChunk['variantBindings'];
  const boundsMin: Vec3 = [Infinity, Infinity, Infinity];
  const boundsMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  const restMin: Vec3 = [Infinity, Infinity, Infinity];
  const restMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  let vertexAt = 0;
  let indexAt = 0;
  let drawn: number | string | undefined;
  for (const p of parts) {
    let sm = submeshes[submeshes.length - 1];
    const key = drawKey(p);
    if (!sm || key !== drawn) {
      drawn = key;
      sm = { material: p.material, firstIndex: indexAt, indexCount: 0, boundsMin: [...p.boundsMin], boundsMax: [...p.boundsMax] };
      submeshes.push(sm);
    }
    vertexBytes.set(p.vertices, vertexAt * stride);
    if (p.secondaryUv) secondaryUv!.set(p.secondaryUv, vertexAt * 8);
    if (p.custom) {
      // Each attribute's run of the record into a stream of its own.
      for (let k = 0, at = 0; k < attributes.length; at += attributes[k].size * 4, k++) {
        const bytes = attributes[k].size * 4;
        for (let u = 0; u < p.vertexCount; u++) {
          attributeBytes[k].set(p.custom.subarray(u * customStride + at, u * customStride + at + bytes), (vertexAt + u) * bytes);
        }
      }
    }
    for (let i = 0; i < p.indices.length; i++) {
      const value = p.indices[i] + vertexAt;
      if (indexSize === 2) idv.setUint16((indexAt + i) * 2, value, true);
      else idv.setUint32((indexAt + i) * 4, value, true);
    }
    if (p.variantMappings) (variantBindings ??= []).push({ part: tocParts.length, mappings: p.variantMappings });
    tocParts.push({ name: p.name, submesh: submeshes.length - 1, firstIndex: indexAt, indexCount: p.indices.length, ...p.source });
    sm.indexCount += p.indices.length;
    for (let c = 0; c < 3; c++) {
      sm.boundsMin[c] = Math.min(sm.boundsMin[c], p.boundsMin[c]);
      sm.boundsMax[c] = Math.max(sm.boundsMax[c], p.boundsMax[c]);
      boundsMin[c] = Math.min(boundsMin[c], p.boundsMin[c]);
      boundsMax[c] = Math.max(boundsMax[c], p.boundsMax[c]);
      restMin[c] = Math.min(restMin[c], p.restMin[c]);
      restMax[c] = Math.max(restMax[c], p.restMax[c]);
    }
    vertexAt += p.vertexCount;
    indexAt += p.indices.length;
  }
  let morphBytes: Uint8Array | null = null;
  let extents: Float64Array | null = null;
  if (morph) {
    // Welding wants each vertex's targets together; the shader wants each target's vertices together.
    const T = morph.targets, e = morph.entry;
    morphBytes = new Uint8Array(T * vertexCount * e);
    let v0 = 0;
    for (const p of parts) {
      const src = p.morph as Uint8Array;
      for (let u = 0; u < p.vertexCount; u++) {
        for (let t = 0; t < T; t++) morphBytes.set(src.subarray((u * T + t) * e, (u * T + t + 1) * e), (t * vertexCount + v0 + u) * e);
      }
      v0 += p.vertexCount;
    }
    extents = morphExtents(morphBytes, vertexCount, T, morph.attributes, morph.scales, morph.ranges);
  }
  return {
    vertexBytes, secondaryUv, attributes: attributeBytes, vertexCount, indexBytes, indexCount, indexFormat, boundsMin, boundsMax, restMin, restMax,
    submeshes, parts: tocParts, variantBindings, morphBytes, morphExtents: extents,
  };
}

/** Builds the mesh, or returns null when every triangle was degenerate. */
export function buildMesh(layout: VertexLayoutName, inputs: PartInput[], warn: (m: string) => void, options: BuildMeshOptions = {}): BuiltMesh | null {
  const stride = vertexStrideOf(layout);
  // The vertex attributes: the packer groups parts by them (build.ts), so every part has the same ones.
  const signature = customSignature(inputs[0]?.prim.streams.custom);
  for (const p of inputs) {
    if (customSignature(p.prim.streams.custom) !== signature) fail(`buildMesh: part '${p.prim.name}' has other vertex attributes than the mesh's other parts`);
  }
  const attributes = (inputs[0]?.prim.streams.custom ?? []).map((c) => ({ name: c.name, size: c.size }));
  const customStride = attributes.reduce((n, a) => n + a.size * 4, 0);
  const stats: MeshBuildStats = {
    parts: 0,
    srcVertices: 0,
    srcTriangles: 0,
    preWeldVertices: 0,
    vertices: 0,
    triangles: 0,
    degenerate: 0,
    acmrBefore: 0,
    acmrAfter: 0,
    tangents: { source: 0, generated: 0, arbitrary: 0, split: 0 },
    errors: emptyErrors(),
    flatNormalParts: 0,
    fixedNormals: 0,
    unweightedVertices: 0,
    droppedInfluences: 0,
    instanced: { parts: 0, vertices: 0, triangles: 0, bytes: 0, tocBytes: 0 },
    movingVertices: 0,
    morph: null,
  };

  // 1. Tangents per part.
  const work = inputs.map((p) => {
    let streams = p.prim.streams;
    let indices = p.prim.indices;
    if (streams.tangent) {
      const fixedCount = normalizeSourceTangents(streams);
      stats.tangents.source += streams.count - fixedCount;
      stats.tangents.arbitrary += fixedCount;
    } else {
      const r = generateTangents(streams, indices, p.normalMapped);
      streams = r.streams;
      indices = r.indices;
      stats.tangents.generated += r.generated;
      stats.tangents.arbitrary += r.arbitrary;
      stats.tangents.split += r.split;
    }
    stats.srcVertices += p.prim.srcVertexCount;
    stats.srcTriangles += p.prim.srcTriangleCount;
    if (p.prim.flatNormals) stats.flatNormalParts++;
    stats.fixedNormals += p.prim.fixedNormals;
    stats.unweightedVertices += p.prim.unweightedVertices;
    stats.droppedInfluences += p.prim.droppedInfluences;
    return { input: p, streams, indices };
  });

  // 2. Quantisation ranges over the whole group. A position step swaps the group's box for one of its grid's; skinned
  // meshes keep their own, since a posed surface meets nothing exactly.
  const ranges = quantRangesOf(work.map((w) => w.streams));
  let step: number | undefined;
  if (options.positionStep !== undefined && layout === 'static') {
    const grid = positionGrid(ranges.positionOffset, ranges.positionOffset.map((v, c) => v + ranges.positionScale[c]), options.positionStep);
    step = grid.step;
    ranges.positionOffset = grid.offset;
    ranges.positionScale = grid.scale;
  }
  const hasUv0 = work.some((w) => w.streams.uv0);
  // Vertex colours take uv.zw for the whole mesh (parts without COLOR_0 get white), so the lightmap
  // UV of any of its parts cannot be kept: COLOR_0 is what the file shows, TEXCOORD_1 as a lightmap
  // set has no reader in a pack (a material that samples it already has it in uv0, uv.ts).
  const hasColor = work.some((w) => w.streams.color);
  const hasUv1 = !hasColor && work.some((w) => w.streams.uv1);
  if (hasColor) {
    const dropped = work.filter((w) => w.streams.uv1).map((w) => `'${w.input.prim.name}'`);
    if (dropped.length > 0) {
      warn(
        `TEXCOORD_1 of ${dropped.slice(0, 3).join(', ')}${dropped.length > 3 ? ', …' : ''} is not kept as lightmap UV: ` +
          `COLOR_0 takes that slot in this mesh, which therefore cannot take a lightmap`,
      );
    }
  }

  // 2b. Morph targets: one scale per target and attribute over the whole group, so its chunks decode alike.
  let morph: MorphLayout | null = null;
  if (work.some((w) => w.streams.morph)) {
    const T = (work.find((w) => w.streams.morph)?.streams.morph as NonNullable<VertexStreams['morph']>).targets;
    let attributes = 1;
    for (const w of work) {
      const m = w.streams.morph;
      if (!m || m.targets !== T) fail(`part '${w.input.prim.name}' has ${m ? m.targets : 0} morph targets where its mesh has ${T}`);
      attributes = Math.max(attributes, m.attributes);
    }
    const scales = new Float64Array(T * 3);
    for (const w of work) {
      const d = (w.streams.morph as NonNullable<VertexStreams['morph']>).data;
      for (let i = 0; i < d.length; i++) {
        const k = ((i / MORPH_FLOATS) | 0) % T, a = ((i % MORPH_FLOATS) / 3) | 0;
        if (a < attributes) scales[k * 3 + a] = Math.max(scales[k * 3 + a], Math.abs(d[i]));
      }
    }
    // Scales are stored in the TOC as JSON numbers; round them to float32 first, so the reader's
    // float32 copy and the packer's decoding agree.
    for (let i = 0; i < scales.length; i++) scales[i] = Math.fround(scales[i]);
    // Tangent (then normal) deltas that are zero in every target cost words and shader work for nothing.
    const unused = (a: number): boolean => {
      for (let t = 0; t < T; t++) if (scales[t * 3 + a] !== 0) return false;
      return true;
    };
    while (attributes > 1 && unused(attributes - 1)) attributes--;
    const ranges = new Float64Array(T * 2);
    for (let t = 0; t < T; t++) {
      ranges[t * 2] = Math.min(0, options.weightRanges ? options.weightRanges[t * 2] : 0);
      ranges[t * 2 + 1] = Math.max(1, options.weightRanges ? options.weightRanges[t * 2 + 1] : 1);
    }
    morph = { targets: T, attributes, entry: MORPH_WORDS[attributes] * 4, scales, ranges };
    stats.morph = { targets: T, attributes, positionError: 0, bytes: 0 };
  }
  const morphStride = morph ? morph.targets * morph.entry : 0;

  // 3. Per part: quantise, weld, drop degenerates, cache order, first-use order. With morph targets each
  //    vertex's deltas travel with it as part of its record: two vertices that agree at rest but move
  //    apart are never welded, and every reorder carries the deltas along.
  let missesBefore = 0;
  let missesAfter = 0;
  const prepared: PreparedPart[] = [];
  for (const w of work) {
    stats.preWeldVertices += w.streams.count;
    const bytes = quantizeStreams(w.streams, layout, ranges, hasColor);
    measureQuantization(bytes, w.streams, layout, ranges, stats.errors, hasColor);
    let records = bytes, recordStride = stride;
    const alternate = w.streams.secondaryUv;
    if (alternate) {
      const encoded = new Uint8Array(alternate.length * 4);
      const view = new DataView(encoded.buffer);
      for (let i = 0; i < alternate.length; i++) view.setFloat32(i * 4, alternate[i], true);
      records = joinRecords(records, recordStride, encoded, 8, w.streams.count);
      recordStride += 8;
    }
    // The vertex attributes ride in the record too: two vertices with other values are never welded, and every
    // reorder carries them along.
    const custom = w.streams.custom ?? [];
    if (custom.length > 0) {
      const encoded = new Uint8Array(w.streams.count * customStride);
      const view = new DataView(encoded.buffer);
      for (let v = 0, at = 0; v < w.streams.count; v++) {
        for (const c of custom) for (let k = 0; k < c.size; k++, at += 4) view.setFloat32(at, c.values[v * c.size + k], true);
      }
      records = joinRecords(records, recordStride, encoded, customStride, w.streams.count);
      recordStride += customStride;
    }
    const meshStride = recordStride;
    if (morph) {
      const q = quantizeMorph(w.streams, morph);
      (stats.morph as NonNullable<MeshBuildStats['morph']>).positionError = Math.max((stats.morph as NonNullable<MeshBuildStats['morph']>).positionError, q.error);
      records = joinRecords(records, recordStride, q.bytes, morphStride, w.streams.count);
      recordStride += morphStride;
    }
    const welded = weldVertices(records, recordStride, w.indices);
    const clean = removeDegenerateTriangles(welded.vertices, recordStride, welded.indices, morph === null);
    stats.degenerate += clean.removed;
    const tris = clean.indices.length / 3;
    if (tris === 0) {
      warn(`part '${w.input.prim.name}' has no non-degenerate triangles; dropped`);
      continue;
    }
    missesBefore += acmr(clean.indices, welded.vertexCount) * tris;
    const optimized = optimizeVertexCache(clean.indices, welded.vertexCount);
    missesAfter += acmr(optimized, welded.vertexCount) * tris;
    const ordered = reorderVerticesFirstUse(welded.vertices, recordStride, optimized);
    const [meshBytes, morphBytes] = morph
      ? splitRecords(ordered.vertices, meshStride, morphStride, ordered.vertexCount)
      : [ordered.vertices, null];
    const [withUv, customBytes] = custom.length > 0
      ? splitRecords(meshBytes, meshStride - customStride, customStride, ordered.vertexCount)
      : [meshBytes, null];
    const [vertices, secondaryUv] = alternate
      ? splitRecords(withUv, stride, 8, ordered.vertexCount)
      : [withUv, null];
    const p = w.streams.position;
    const bmin: Vec3 = [Infinity, Infinity, Infinity];
    const bmax: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < w.indices.length; i++) {
      const v = w.indices[i];
      for (let c = 0; c < 3; c++) {
        const x = p[v * 3 + c];
        if (x < bmin[c]) bmin[c] = x;
        if (x > bmax[c]) bmax[c] = x;
      }
    }
    // With morph targets, each vertex anywhere its targets can take it (morphExtents, from the same encoding).
    let mmin = bmin, mmax = bmax;
    if (morph) {
      const reach = sourceMorphExtents(w.streams, morph);
      // Deltas move the decoded vertex. Rounding only the final box can miss a tip that rounded out at rest.
      const base = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      mmin = [Infinity, Infinity, Infinity];
      mmax = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < w.indices.length; i++) {
        const v = w.indices[i];
        for (let c = 0; c < 3; c++) {
          const code = base.getUint16(v * stride + c * 2, true);
          const x = dequantizeUnorm16(code, ranges.positionOffset[c], ranges.positionScale[c]);
          if (x + reach[v * 6 + c] < mmin[c]) mmin[c] = x + reach[v * 6 + c];
          if (x + reach[v * 6 + 3 + c] > mmax[c]) mmax[c] = x + reach[v * 6 + 3 + c];
        }
      }
    }
    // On a grid the culling box is that of the rounded positions; a morphed mesh's reach rounds outward.
    if (step !== undefined) {
      for (let c = 0; c < 3; c++) {
        bmin[c] = onGrid(bmin[c], step);
        bmax[c] = onGrid(bmax[c], step);
        if (morph) {
          mmin[c] = Math.floor(mmin[c] / step) * step + 0;
          mmax[c] = Math.ceil(mmax[c] / step) * step + 0;
        }
      }
    }
    prepared.push({
      name: w.input.prim.name,
      material: w.input.material,
      variantMappings: w.input.variantMappings,
      source: w.input.source,
      vertices,
      secondaryUv,
      custom: customBytes,
      vertexCount: ordered.vertexCount,
      indices: ordered.indices,
      boundsMin: mmin,
      boundsMax: mmax,
      restMin: bmin,
      restMax: bmax,
      instanced: w.input.instanced === true,
      morph: morphBytes,
    });
    stats.parts++;
    stats.vertices += ordered.vertexCount;
    if (w.input.moving) stats.movingVertices += ordered.vertexCount;
    stats.triangles += tris;
  }
  if (prepared.length === 0) return null;
  stats.acmrBefore = stats.triangles ? missesBefore / stats.triangles : 0;
  stats.acmrAfter = stats.triangles ? missesAfter / stats.triangles : 0;
  if (stats.errors.uv1Clamped > 0) {
    warn(`${stats.errors.uv1Clamped} lightmap UV components lie outside [0, 1]; clamped`);
  }
  if (stats.errors.colorClamped > 0) {
    warn(`${stats.errors.colorClamped} COLOR_0 components lie outside [0, 1]; clamped`);
  }

  // 4. Parts grouped by material (first appearance), then split into chunks
  //    of at most 65 535 vertices so every chunk keeps uint16 indices.
  // One pass into a map (insertion order is first appearance): parts and materials can both number in the thousands.
  const byMaterial = new Map<number | string, PreparedPart[]>();
  for (const p of prepared) {
    const key = drawKey(p);
    const list = byMaterial.get(key);
    if (list) list.push(p);
    else byMaterial.set(key, [p]);
  }
  const ordered: PreparedPart[] = [...byMaterial.values()].flat();
  const groups: PreparedPart[][] = [];
  let current: PreparedPart[] = [];
  let currentVertices = 0;
  for (const p of ordered) {
    if (current.length > 0 && currentVertices + p.vertexCount > UINT16_MAX_VERTICES) {
      groups.push(current);
      current = [];
      currentVertices = 0;
    }
    current.push(p);
    currentVertices += p.vertexCount;
  }
  groups.push(current);
  for (const g of groups) {
    if (g.length === 1 && g[0].vertexCount > UINT16_MAX_VERTICES) {
      warn(`part '${g[0].name}' has ${g[0].vertexCount} vertices; it needs uint32 indices`);
    }
  }

  const chunks = groups.map((g) => assembleChunk(g, stride, morph, attributes));
  if (stats.morph) stats.morph.bytes = chunks.reduce((n, c) => n + (c.morphBytes ? c.morphBytes.length : 0), 0);

  // What the expanded instances cost, taken from the chunks as they will be written:
  // the index size is the chunk's, and a part's TOC entry is the JSON the writer stores.
  const utf8 = new TextEncoder();
  groups.forEach((g, k) => {
    const indexSize = chunks[k].indexFormat === 'uint16' ? 2 : 4;
    g.forEach((p, j) => {
      if (!p.instanced) return;
      stats.instanced.parts++;
      stats.instanced.vertices += p.vertexCount;
      stats.instanced.triangles += p.indices.length / 3;
      stats.instanced.bytes += p.vertexCount * (stride + (chunks[k].secondaryUv ? 8 : 0) + customStride) + p.indices.length * indexSize;
      // One entry of the parts array and the comma that separates it from the next.
      stats.instanced.tocBytes += utf8.encode(JSON.stringify(chunks[k].parts[j])).length + 1;
    });
  });

  return {
    layout,
    vertexStride: stride,
    ranges,
    ...(step === undefined ? {} : { positionStep: step }),
    hasUv0,
    hasUv1,
    hasColor,
    morph: morph ? { targets: morph.targets, attributes: morph.attributes, scales: Array.from(morph.scales) } : null,
    attributes,
    chunks,
    stats,
  };
}

/** Decodes one vertex of a §5 vertex buffer (tests and inspection). */
export function decodeVertex(
  vertices: Uint8Array,
  layout: VertexLayoutName,
  v: number,
  r: QuantRanges,
): { position: Vec3; normal: Vec3; tangent: Vec3; sign: number; uv0: Vec2; uv1: Vec2; color: number[]; joints: number[]; weights: number[] } {
  const stride = vertexStrideOf(layout);
  const dv = new DataView(vertices.buffer, vertices.byteOffset + v * stride, stride);
  const position: Vec3 = [0, 0, 0];
  for (let c = 0; c < 3; c++) position[c] = dequantizeUnorm16(dv.getUint16(c * 2, true), r.positionOffset[c], r.positionScale[c]);
  const normal: Vec3 = [0, 0, 0];
  const tangent: Vec3 = [0, 0, 0];
  octDecodeSnorm16(dv.getInt16(8, true), dv.getInt16(10, true), normal);
  octDecodeSnorm16(dv.getInt16(12, true), dv.getInt16(14, true), tangent);
  const uv0: Vec2 = [0, 0];
  const uv1: Vec2 = [0, 0];
  for (let c = 0; c < 2; c++) {
    uv0[c] = dequantizeUnorm16(dv.getUint16(16 + c * 2, true), r.uv0Offset[c], r.uv0Scale[c]);
    uv1[c] = dequantizeUnorm16(dv.getUint16(20 + c * 2, true), UV1_OFFSET[c], UV1_SCALE[c]);
  }
  const joints: number[] = [];
  const weights: number[] = [];
  if (layout === 'skinned') {
    for (let c = 0; c < 4; c++) {
      joints.push(dv.getUint8(24 + c));
      weights.push(dv.getUint8(28 + c));
    }
  }
  // The same bytes as uv1, read as a mesh with vertex colours stores them (meaningless on other meshes).
  const color = [0, 1, 2, 3].map((c) => dv.getUint8(VERTEX_OFFSET_COLOR + c) / 255);
  return { position, normal, tangent, sign: decodeBitangentSign(dv.getUint16(6, true)), uv0, uv1, color, joints, weights };
}
