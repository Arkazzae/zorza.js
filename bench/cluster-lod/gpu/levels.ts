// The archive of the WebGL 2 page (decision C7): what it needs to draw a fixture as ordinary meshes, the source
// mesh, the DAG's vertices (the source's, then those simplification made), triangles, cluster table and group
// errors (so the page takes the fixed-error cuts of cuts.ts itself and can break them on purpose), the hand-made
// levels (hand.ts) and the sphere lod.ts measures.
//
// | Bytes     | Contents                                                                                  |
// | --------- | ----------------------------------------------------------------------------------------- |
// | 0-11      | magic 'ZCLL' (0x4c4c435a), version 1, header length in bytes                              |
// | 12-       | header: UTF-8 JSON (LevelsHeader), padded with spaces so the sections start 8-aligned      |
// | then      | the header's sections, each at its byte offset (a multiple of 8) from the header's end    |
//
// Cluster records are four words: indexOffset, indexCount, producedBy and belongsTo (as int32, −1 for none).
import type { ClusterLodDag } from '../../../src/cluster-lod/dag/types.ts';
import type { ClusterLodMesh } from '../types.ts';

export const LEVELS_MAGIC = 0x4c4c435a; // 'ZCLL'
const VERSION = 1;

type Kind = 'f32' | 'u32' | 'i32' | 'f64';
const ARRAYS = { f32: Float32Array, u32: Uint32Array, i32: Int32Array, f64: Float64Array } as const;

/** A hand-made level: the triangle count asked for and the indices over the source vertices the simplifier gave. */
export interface HandLevel {
  readonly target: number;
  readonly indices: Uint32Array;
}

export interface LevelsHeader {
  readonly name: string;
  readonly material: number;
  /** Encloses every source and DAG vertex, so every level of either set. */
  readonly sphere: { readonly center: [number, number, number]; readonly radius: number };
  /** ClusterLodDag.sourceVertices: the DAG's vertex arrays start with the source's. */
  readonly sourceVertices: number;
  /** Triangle counts asked of the hand-made levels, finest first, matching sections hand0, hand1, … */
  readonly handTargets: readonly number[];
  readonly sections: Record<string, { readonly offset: number; readonly length: number; readonly kind: Kind }>;
}

export interface Levels {
  readonly header: LevelsHeader;
  readonly source: ClusterLodMesh;
  /** The DAG as cuts.ts reads it: vertices, triangles, cluster table and group errors; nothing else is kept. */
  readonly dag: ClusterLodDag;
  readonly hand: readonly HandLevel[];
}

/** A sphere around every given position: the box centre, the farthest point, grown past float32 rounding. */
export function enclosingSphere(...lists: readonly Float32Array[]): { center: [number, number, number]; radius: number } {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const p of lists) for (let i = 0; i < p.length; i += 3) for (let a = 0; a < 3; a++) {
    min[a] = Math.min(min[a], p[i + a]); max[a] = Math.max(max[a], p[i + a]);
  }
  const center = [0, 1, 2].map(a => Math.fround((min[a] + max[a]) / 2)) as [number, number, number];
  let radius = 0;
  for (const p of lists) for (let i = 0; i < p.length; i += 3) {
    radius = Math.max(radius, Math.hypot(p[i] - center[0], p[i + 1] - center[1], p[i + 2] - center[2]));
  }
  return { center, radius: Math.fround(radius * (1 + 1e-6)) };
}

export function writeLevels(name: string, source: ClusterLodMesh, dag: ClusterLodDag, hand: readonly HandLevel[]): Uint8Array {
  if (dag.fallbackReason !== null) throw new Error(`Cluster LOD levels: ${name} has no DAG (${dag.fallbackReason})`);
  const clusters = new Int32Array(4 * dag.clusters.length);
  dag.clusters.forEach((c, i) => clusters.set([c.indexOffset, c.indexCount, c.producedBy, c.belongsTo], 4 * i));
  const blobs: [string, Kind, ArrayLike<number>][] = [
    ['sourcePositions', 'f32', source.positions], ['sourceNormals', 'f32', source.normals], ['sourceUvs', 'f32', source.uvs],
    ['sourceIndices', 'u32', source.indices],
    ['dagPositions', 'f32', dag.positions], ['dagNormals', 'f32', dag.normals], ['dagUvs', 'f32', dag.uvs], ['dagIndices', 'u32', dag.indices],
    ['clusters', 'i32', clusters], ['groupErrors', 'f64', dag.groups.map(g => g.error)],
    ...hand.map((h, k) => [`hand${k}`, 'u32', h.indices] as [string, Kind, ArrayLike<number>]),
  ];
  // Offsets count from the end of the header, so the header's length does not depend on them.
  const sections: LevelsHeader['sections'] = {};
  let size = 0;
  for (const [key, kind, data] of blobs) {
    sections[key] = { offset: size, length: data.length, kind };
    size += Math.ceil(data.length * ARRAYS[kind].BYTES_PER_ELEMENT / 8) * 8;
  }
  const header: LevelsHeader = {
    name, material: source.material, sphere: enclosingSphere(source.positions, dag.positions), sourceVertices: dag.sourceVertices,
    handTargets: hand.map(h => h.target), sections,
  };
  const json = new TextEncoder().encode(JSON.stringify(header)), start = Math.ceil((12 + json.length) / 8) * 8;
  const bytes = new Uint8Array(start + size);
  new Uint32Array(bytes.buffer, 0, 3).set([LEVELS_MAGIC, VERSION, start - 12]);
  bytes.fill(0x20, 12, start);
  bytes.set(json, 12);
  for (const [key, kind, data] of blobs) new ARRAYS[kind](bytes.buffer, start + sections[key].offset, data.length).set(Array.from(data));
  return bytes;
}

export function readLevels(buffer: ArrayBuffer): Levels {
  const words = new Uint32Array(buffer, 0, 3);
  if (words[0] !== LEVELS_MAGIC || words[1] !== VERSION) throw new RangeError('Cluster LOD levels: wrong magic or version');
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 12, words[2]))) as LevelsHeader, start = 12 + words[2];
  const section = <K extends Kind>(key: string, kind: K): InstanceType<(typeof ARRAYS)[K]> => {
    const s = header.sections[key], at = start + (s?.offset ?? 0);
    if (!s || s.kind !== kind) throw new RangeError(`Cluster LOD levels: section ${key} is missing`);
    if (at % 8 !== 0 || at + s.length * ARRAYS[kind].BYTES_PER_ELEMENT > buffer.byteLength) throw new RangeError(`Cluster LOD levels: section ${key} is out of range`);
    return new ARRAYS[kind](buffer, at, s.length) as InstanceType<(typeof ARRAYS)[K]>;
  };
  const source: ClusterLodMesh = {
    positions: section('sourcePositions', 'f32'), normals: section('sourceNormals', 'f32'), uvs: section('sourceUvs', 'f32'),
    indices: section('sourceIndices', 'u32'), material: header.material,
  };
  const positions = section('dagPositions', 'f32'), indices = section('dagIndices', 'u32'), table = section('clusters', 'i32');
  const errors = section('groupErrors', 'f64'), dagVertices = positions.length / 3;
  const empty = new Uint32Array(0), bounds = { center: [0, 0, 0] as [number, number, number], radius: 0 };
  const clusters = Array.from({ length: table.length / 4 }, (_, i) => {
    const [indexOffset, indexCount, producedBy, belongsTo] = table.subarray(4 * i, 4 * i + 4);
    if (indexOffset < 0 || indexCount < 0 || indexOffset + indexCount > indices.length || producedBy >= errors.length || belongsTo >= errors.length) {
      throw new RangeError(`Cluster LOD levels: cluster ${i} is out of range`);
    }
    return { indexOffset, indexCount, vertexCount: 0, bounds, level: 0, producedBy, belongsTo };
  });
  for (const v of indices) if (v >= dagVertices) throw new RangeError('Cluster LOD levels: a DAG index is past the vertices');
  const groups = Array.from(errors, error => ({
    level: 0, bounds, error, simplifyError: error, simplifyLowerError: error, firstVertex: 0, addedVertices: 0, clusters: empty, outputs: empty, children: empty,
  }));
  const dag: ClusterLodDag = {
    positions, normals: section('dagNormals', 'f32'), uvs: section('dagUvs', 'f32'), sourceVertices: header.sourceVertices, material: header.material, indices, clusters, groups,
    levels: [], originalIndices: source.indices, fallbackReason: null,
  };
  const sourceVertices = source.positions.length / 3;
  const hand = header.handTargets.map((target, k) => {
    const list = section(`hand${k}`, 'u32');
    for (const v of list) if (v >= sourceVertices) throw new RangeError(`Cluster LOD levels: hand-made level ${k} indexes past the source vertices`);
    return { target, indices: list };
  });
  return { header, source, dag, hand };
}
