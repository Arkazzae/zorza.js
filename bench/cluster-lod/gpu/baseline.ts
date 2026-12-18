// The comparison meshes of the GPU pilot, outside the C5 pool: every DAG vertex as a 16-byte pool vertex
// record with origin 0 (the same grid, so the same bits as the pool decodes), the source triangles as level 0
// and the fixed-error cuts of cuts.ts as levels 1 to 7, all as u32 indices. Modes (a) and (b) draw these with
// ordinary indexed draws.
//
// | Word      | Contents                                                                  |
// | --------- | ------------------------------------------------------------------------- |
// | 0-3       | magic 'ZCLB' (0x424c435a), version 1, vertex count, level count L         |
// | 4 + 4k    | level k: first index word, index count, error (f32), triangle count       |
// | 4 + 4L    | vertex records, 4 words each (pool.ts layout, origin 0)                   |
// | then      | indices of level 0, then level 1, …                                       |
import type { ClusterLodDag } from '../../../src/cluster-lod/dag/types.ts';
import { fixedErrorCuts } from './cuts.ts';
import type { WrittenPool } from './pool.ts';

export const BASELINE_MAGIC = 0x424c435a; // 'ZCLB'

export interface BaselineLevel {
  readonly indexWord: number;
  readonly indexCount: number;
  readonly error: number;
}

export interface Baseline {
  readonly vertexCount: number;
  readonly levels: readonly BaselineLevel[];
  readonly records: Uint32Array;
  readonly indices: Uint32Array;
  /** First word of the indices in the file. */
  readonly indexBase: number;
}

export function writeBaseline(dag: ClusterLodDag, pool: WrittenPool): Uint32Array {
  const cuts = fixedErrorCuts(dag).slice(1);
  const levels = [dag.originalIndices, ...cuts.map(c => c.indices)], errors = [0, ...cuts.map(c => c.error)];
  const vertexCount = pool.records.length / 4, head = 4 + 4 * levels.length;
  const total = head + pool.records.length + levels.reduce((n, l) => n + l.length, 0);
  const words = new Uint32Array(total), floats = new Float32Array(words.buffer);
  words.set([BASELINE_MAGIC, 1, vertexCount, levels.length]);
  words.set(pool.records, head);
  let at = head + pool.records.length;
  levels.forEach((indices, k) => {
    words.set([at, indices.length, 0, indices.length / 3], 4 + 4 * k);
    floats[4 + 4 * k + 2] = errors[k];
    words.set(indices, at);
    at += indices.length;
  });
  return words;
}

export function readBaseline(words: Uint32Array): Baseline {
  if (words[0] !== BASELINE_MAGIC || words[1] !== 1) throw new RangeError('Cluster LOD baseline: wrong magic or version');
  const vertexCount = words[2], count = words[3], head = 4 + 4 * count, floats = new Float32Array(words.buffer, words.byteOffset, words.length);
  const levels: BaselineLevel[] = [];
  const indexBase = head + 4 * vertexCount;
  for (let k = 0; k < count; k++) {
    const indexWord = words[4 + 4 * k], indexCount = words[5 + 4 * k];
    if (indexWord < indexBase || indexWord + indexCount > words.length) throw new RangeError(`Cluster LOD baseline: level ${k} is out of range`);
    levels.push({ indexWord: indexWord - indexBase, indexCount, error: floats[6 + 4 * k] });
  }
  const indices = words.subarray(indexBase);
  for (const v of indices) if (v >= vertexCount) throw new RangeError('Cluster LOD baseline: index past the vertices');
  return { vertexCount, levels, records: words.subarray(head, indexBase), indices, indexBase };
}
