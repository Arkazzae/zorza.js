// Builds one pack mesh from primitive instances: tangents, quantisation to
// the §5 vertex layouts, welding, degenerate-triangle removal, vertex cache
// order, first-use vertex order, and submesh assembly with uint16 indices
// whenever every draw range fits.

import {
  UINT16_MAX_VERTICES,
  VERTEX_OFFSET_COLOR,
  VERTEX_OFFSET_JOINTS,
  VERTEX_OFFSET_NORMAL_TANGENT,
  VERTEX_OFFSET_POSITION,
  VERTEX_OFFSET_UV,
  VERTEX_OFFSET_WEIGHTS,
  alignUp,
  decodeBitangentSign,
  dequantizeUnorm16,
  encodeBitangentSign,
  octDecodeSnorm16,
  octEncodeSnorm16,
  quantizeUnorm16,
  vertexStrideOf,
} from '../../src/asset/pack-format.ts';
import type { TocPart, TocSubmesh, Vec2, Vec3, VertexLayoutName } from '../../src/asset/pack-format.ts';
import type { SourcePrimitive, VertexStreams } from './primitives.ts';
import { generateTangents, normalizeSourceTangents } from './tangents.ts';
import { acmr, optimizeVertexCache, reorderVerticesFirstUse } from './vcache.ts';

export interface QuantRanges {
  positionOffset: Vec3;
  positionScale: Vec3;
  uv0Offset: Vec2;
  uv0Scale: Vec2;
}

/** The lightmap UV is stored as plain unorm16 over [0, 1] (the renderer applies the atlas placement). */
const UV1_OFFSET: Vec2 = [0, 0];
const UV1_SCALE: Vec2 = [1, 1];

/** Largest quantisation errors seen, measured by decoding what was encoded. */
export interface QuantErrors {
  /** Max per-axis position error, metres. */
  position: number;
  /** Max normal angle error, degrees. */
  normalDeg: number;
  /** Max tangent angle error, degrees. */
  tangentDeg: number;
  /** Max per-component uv0 error, UV units. */
  uv0: number;
  /** The same per axis, [u, v]: a texture tiled along one axis multiplies only that one. */
  uv0Axis: [number, number];
  /** Max per-component uv1 error, UV units (includes clamping to [0, 1]). */
  uv1: number;
  /** uv1 components outside [0, 1], clamped. */
  uv1Clamped: number;
  /** Max per-channel COLOR_0 error after 8-bit quantisation, linear units (includes clamping to [0, 1]). */
  color: number;
  /** COLOR_0 components outside [0, 1], clamped. */
  colorClamped: number;
}

export function emptyErrors(): QuantErrors {
  return { position: 0, normalDeg: 0, tangentDeg: 0, uv0: 0, uv0Axis: [0, 0], uv1: 0, uv1Clamped: 0, color: 0, colorClamped: 0 };
}

/** COLOR_0 channel → unorm8: linear, rounded to nearest, clamped to [0, 1]. */
export function quantizeColor8(value: number): number {
  const q = Math.round(value * 255);
  return q < 0 ? 0 : q > 255 ? 255 : q;
}

const DEG = 180 / Math.PI;

function angleDeg(ax: number, ay: number, az: number, b: number[]): number {
  const l = Math.hypot(ax, ay, az);
  if (!(l > 0)) return 0;
  const c = (ax * b[0] + ay * b[1] + az * b[2]) / l;
  return Math.acos(c > 1 ? 1 : c < -1 ? -1 : c) * DEG;
}

/**
 * Quantises vertex streams into §5 vertex bytes and records the errors. With `colors` (the mesh has
 * vertex colours) uv.zw holds COLOR_0 as unorm8 RGBA, white where the part has none, and uv1 is not written.
 */
export function quantizeStreams(
  s: VertexStreams,
  layout: VertexLayoutName,
  r: QuantRanges,
  errors: QuantErrors,
  colors = false,
): Uint8Array {
  const stride = vertexStrideOf(layout);
  const out = new Uint8Array(s.count * stride);
  const dv = new DataView(out.buffer);
  const oct = [0, 0];
  const dec = [0, 0, 0];
  const t = s.tangent;
  for (let v = 0; v < s.count; v++) {
    const o = v * stride;
    for (let c = 0; c < 3; c++) {
      const value = s.position[v * 3 + c];
      const q = quantizeUnorm16(value, r.positionOffset[c], r.positionScale[c]);
      dv.setUint16(o + VERTEX_OFFSET_POSITION + c * 2, q, true);
      const e = Math.abs(dequantizeUnorm16(q, r.positionOffset[c], r.positionScale[c]) - value);
      if (e > errors.position) errors.position = e;
    }
    const sign = t ? (t[v * 4 + 3] < 0 ? -1 : 1) : 1;
    dv.setUint16(o + VERTEX_OFFSET_POSITION + 6, encodeBitangentSign(sign), true);

    const nx = s.normal[v * 3], ny = s.normal[v * 3 + 1], nz = s.normal[v * 3 + 2];
    octEncodeSnorm16(nx, ny, nz, oct, 0);
    dv.setInt16(o + VERTEX_OFFSET_NORMAL_TANGENT, oct[0], true);
    dv.setInt16(o + VERTEX_OFFSET_NORMAL_TANGENT + 2, oct[1], true);
    octDecodeSnorm16(oct[0], oct[1], dec);
    const en = angleDeg(nx, ny, nz, dec);
    if (en > errors.normalDeg) errors.normalDeg = en;
    if (t) {
      const tx = t[v * 4], ty = t[v * 4 + 1], tz = t[v * 4 + 2];
      octEncodeSnorm16(tx, ty, tz, oct, 0);
      dv.setInt16(o + VERTEX_OFFSET_NORMAL_TANGENT + 4, oct[0], true);
      dv.setInt16(o + VERTEX_OFFSET_NORMAL_TANGENT + 6, oct[1], true);
      octDecodeSnorm16(oct[0], oct[1], dec);
      const et = angleDeg(tx, ty, tz, dec);
      if (et > errors.tangentDeg) errors.tangentDeg = et;
    }

    const uvSets: [Float32Array | null, number, Vec2, Vec2, 'uv0' | 'uv1'][] = [
      [s.uv0, 0, r.uv0Offset, r.uv0Scale, 'uv0'],
      [s.uv1, 4, UV1_OFFSET, UV1_SCALE, 'uv1'],
    ];
    for (const [uv, at, off, scale, key] of uvSets) {
      if (!uv || (colors && key === 'uv1')) continue;
      for (let c = 0; c < 2; c++) {
        const value = uv[v * 2 + c];
        if (key === 'uv1' && (value < 0 || value > 1)) errors.uv1Clamped++;
        const q = quantizeUnorm16(value, off[c], scale[c]);
        dv.setUint16(o + VERTEX_OFFSET_UV + at + c * 2, q, true);
        const e = Math.abs(dequantizeUnorm16(q, off[c], scale[c]) - value);
        if (e > errors[key]) errors[key] = e;
        if (key === 'uv0' && e > errors.uv0Axis[c]) errors.uv0Axis[c] = e;
      }
    }
    if (colors) {
      // Byte order R, G, B, A: the shader reads uv.zw back as two unorm16 and unpacks them as four unorm8.
      const col = s.color;
      for (let c = 0; c < 4; c++) {
        if (!col) { out[o + VERTEX_OFFSET_COLOR + c] = 255; continue; }
        const value = col[v * 4 + c];
        if (value < 0 || value > 1) errors.colorClamped++;
        const q = quantizeColor8(value);
        out[o + VERTEX_OFFSET_COLOR + c] = q;
        const e = Math.abs(q / 255 - value);
        if (e > errors.color) errors.color = e;
      }
    }
    if (layout === 'skinned') {
      const j = s.joints as Uint8Array;
      const w = s.weights as Uint8Array;
      for (let c = 0; c < 4; c++) {
        out[o + VERTEX_OFFSET_JOINTS + c] = j[v * 4 + c];
        out[o + VERTEX_OFFSET_WEIGHTS + c] = w[v * 4 + c];
      }
    }
  }
  return out;
}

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
 * position grid (exact integer test).
 */
export function removeDegenerateTriangles(
  vertices: Uint8Array,
  stride: number,
  indices: Uint32Array,
): { indices: Uint32Array; removed: number } {
  const dv = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength);
  const keep: number[] = [];
  const p = (v: number, c: number): number => dv.getUint16(v * stride + c * 2, true);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    if (a === b || b === c || a === c) continue;
    const ux = p(b, 0) - p(a, 0), uy = p(b, 1) - p(a, 1), uz = p(b, 2) - p(a, 2);
    const vx = p(c, 0) - p(a, 0), vy = p(c, 1) - p(a, 1), vz = p(c, 2) - p(a, 2);
    if (uy * vz - uz * vy === 0 && uz * vx - ux * vz === 0 && ux * vy - uy * vx === 0) continue;
    keep.push(a, b, c);
  }
  return { indices: Uint32Array.from(keep), removed: (indices.length - keep.length) / 3 };
}

export interface PartInput {
  prim: SourcePrimitive;
  /** Pack material index. */
  material: number;
  /** The material samples a normal map, so the tangent basis matters. */
  normalMapped: boolean;
  /** The part is one expanded EXT_mesh_gpu_instancing instance; only counted, never treated differently. */
  instanced?: boolean;
  /** The part follows a joint that clips move (rigid node animation); only counted. */
  moving?: boolean;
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
}


/** One GPU mesh: one vertex buffer, one index buffer, absolute indices. */
export interface BuiltChunk {
  vertexBytes: Uint8Array;
  vertexCount: number;
  indexBytes: Uint8Array;
  indexCount: number;
  indexFormat: 'uint16' | 'uint32';
  boundsMin: Vec3;
  boundsMax: Vec3;
  submeshes: TocSubmesh[];
  parts: TocPart[];
}

export interface BuiltMesh {
  layout: VertexLayoutName;
  vertexStride: number;
  /** Shared by every chunk, so seams between chunks dequantise identically. */
  ranges: QuantRanges;
  hasUv0: boolean;
  hasUv1: boolean;
  /** A part has COLOR_0: uv.zw holds vertex colours in every vertex (VERTEX_OFFSET_COLOR), and hasUv1 is false. */
  hasColor: boolean;
  /**
   * More than one chunk when the group has over 65 535 vertices: parts are
   * split greedily (in material order) so each chunk keeps uint16 indices.
   */
  chunks: BuiltChunk[];
  stats: MeshBuildStats;
}

function range(values: Float32Array[], comps: number, c: number): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const a of values) {
    for (let i = c; i < a.length; i += comps) {
      const v = a[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return min <= max ? [min, max] : [0, 0];
}

interface PreparedPart {
  name: string;
  material: number;
  vertices: Uint8Array;
  vertexCount: number;
  indices: Uint32Array;
  boundsMin: Vec3;
  boundsMax: Vec3;
  instanced: boolean;
}

function assembleChunk(parts: PreparedPart[], stride: number): BuiltChunk {
  const vertexCount = parts.reduce((n, p) => n + p.vertexCount, 0);
  const indexCount = parts.reduce((n, p) => n + p.indices.length, 0);
  const indexFormat: 'uint16' | 'uint32' = vertexCount <= UINT16_MAX_VERTICES ? 'uint16' : 'uint32';
  const indexSize = indexFormat === 'uint16' ? 2 : 4;
  const vertexBytes = new Uint8Array(vertexCount * stride);
  const indexBytes = new Uint8Array(alignUp(indexCount * indexSize, 4));
  const idv = new DataView(indexBytes.buffer);
  const submeshes: TocSubmesh[] = [];
  const tocParts: TocPart[] = [];
  const boundsMin: Vec3 = [Infinity, Infinity, Infinity];
  const boundsMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  let vertexAt = 0;
  let indexAt = 0;
  for (const p of parts) {
    let sm = submeshes[submeshes.length - 1];
    if (!sm || sm.material !== p.material) {
      sm = { material: p.material, firstIndex: indexAt, indexCount: 0, boundsMin: [...p.boundsMin], boundsMax: [...p.boundsMax] };
      submeshes.push(sm);
    }
    vertexBytes.set(p.vertices, vertexAt * stride);
    for (let i = 0; i < p.indices.length; i++) {
      const value = p.indices[i] + vertexAt;
      if (indexSize === 2) idv.setUint16((indexAt + i) * 2, value, true);
      else idv.setUint32((indexAt + i) * 4, value, true);
    }
    tocParts.push({ name: p.name, submesh: submeshes.length - 1, firstIndex: indexAt, indexCount: p.indices.length });
    sm.indexCount += p.indices.length;
    for (let c = 0; c < 3; c++) {
      sm.boundsMin[c] = Math.min(sm.boundsMin[c], p.boundsMin[c]);
      sm.boundsMax[c] = Math.max(sm.boundsMax[c], p.boundsMax[c]);
      boundsMin[c] = Math.min(boundsMin[c], p.boundsMin[c]);
      boundsMax[c] = Math.max(boundsMax[c], p.boundsMax[c]);
    }
    vertexAt += p.vertexCount;
    indexAt += p.indices.length;
  }
  return { vertexBytes, vertexCount, indexBytes, indexCount, indexFormat, boundsMin, boundsMax, submeshes, parts: tocParts };
}

/** Builds the mesh, or returns null when every triangle was degenerate. */
export function buildMesh(layout: VertexLayoutName, inputs: PartInput[], warn: (m: string) => void): BuiltMesh | null {
  const stride = vertexStrideOf(layout);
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

  // 2. Quantisation ranges over the whole group.
  const positions = work.map((w) => w.streams.position);
  const uv0s = work.filter((w) => w.streams.uv0).map((w) => w.streams.uv0 as Float32Array);
  const px = range(positions, 3, 0), py = range(positions, 3, 1), pz = range(positions, 3, 2);
  const u0 = range(uv0s, 2, 0), v0 = range(uv0s, 2, 1);
  const ranges: QuantRanges = {
    positionOffset: [px[0], py[0], pz[0]],
    positionScale: [px[1] - px[0], py[1] - py[0], pz[1] - pz[0]],
    uv0Offset: [u0[0], v0[0]],
    uv0Scale: [u0[1] - u0[0], v0[1] - v0[0]],
  };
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

  // 3. Per part: quantise, weld, drop degenerates, cache order, first-use order.
  let missesBefore = 0;
  let missesAfter = 0;
  const prepared: PreparedPart[] = [];
  for (const w of work) {
    stats.preWeldVertices += w.streams.count;
    const bytes = quantizeStreams(w.streams, layout, ranges, stats.errors, hasColor);
    const welded = weldVertices(bytes, stride, w.indices);
    const clean = removeDegenerateTriangles(welded.vertices, stride, welded.indices);
    stats.degenerate += clean.removed;
    const tris = clean.indices.length / 3;
    if (tris === 0) {
      warn(`part '${w.input.prim.name}' has no non-degenerate triangles; dropped`);
      continue;
    }
    missesBefore += acmr(clean.indices, welded.vertexCount) * tris;
    const optimized = optimizeVertexCache(clean.indices, welded.vertexCount);
    missesAfter += acmr(optimized, welded.vertexCount) * tris;
    const ordered = reorderVerticesFirstUse(welded.vertices, stride, optimized);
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
    prepared.push({
      name: w.input.prim.name,
      material: w.input.material,
      vertices: ordered.vertices,
      vertexCount: ordered.vertexCount,
      indices: ordered.indices,
      boundsMin: bmin,
      boundsMax: bmax,
      instanced: w.input.instanced === true,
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
  const materialOrder: number[] = [];
  for (const p of prepared) if (!materialOrder.includes(p.material)) materialOrder.push(p.material);
  const ordered: PreparedPart[] = [];
  for (const m of materialOrder) for (const p of prepared) if (p.material === m) ordered.push(p);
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

  const chunks = groups.map((g) => assembleChunk(g, stride));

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
      stats.instanced.bytes += p.vertexCount * stride + p.indices.length * indexSize;
      // One entry of the parts array and the comma that separates it from the next.
      stats.instanced.tocBytes += utf8.encode(JSON.stringify(chunks[k].parts[j])).length + 1;
    });
  });

  return {
    layout,
    vertexStride: stride,
    ranges,
    hasUv0: uv0s.length > 0,
    hasUv1,
    hasColor,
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
