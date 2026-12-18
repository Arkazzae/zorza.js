// Decision C7, builder side: fixed-error cuts of the DAG as ordinary indexed meshes. A cut at object-space
// error e takes every cluster whose producing group's error is at most e (a source cluster's is 0) and whose
// group's error is above e (a root cluster's is infinite). Group errors never fall from a group to the groups
// built from it, so the cut is the C4 rule under a constant projection and crack-free by construction.
import type { ClusterLodDag } from '../../../src/cluster-lod/dag/types.ts';

export interface FixedErrorCut {
  /** The object-space error the cut was taken at: 0 for the source mesh, otherwise a group's error. */
  readonly error: number;
  /** DAG cluster ids in the cut. */
  readonly clusters: Uint32Array;
  /** Triangles as DAG vertex indices, the clusters' triangles in cluster order. */
  readonly indices: Uint32Array;
}

const producedError = (dag: ClusterLodDag, c: number) => {
  const g = dag.clusters[c].producedBy;
  return g < 0 ? 0 : dag.groups[g].error;
};
const belongsError = (dag: ClusterLodDag, c: number) => {
  const g = dag.clusters[c].belongsTo;
  return g < 0 ? Infinity : dag.groups[g].error;
};

/** The clusters of the cut at error e. */
export function cutClusters(dag: ClusterLodDag, error: number): Uint32Array {
  const list: number[] = [];
  for (let c = 0; c < dag.clusters.length; c++) if (producedError(dag, c) <= error && belongsError(dag, c) > error) list.push(c);
  return Uint32Array.from(list);
}

export function cutAt(dag: ClusterLodDag, error: number): FixedErrorCut {
  const clusters = cutClusters(dag, error);
  let length = 0;
  for (const c of clusters) length += dag.clusters[c].indexCount;
  const indices = new Uint32Array(length);
  let at = 0;
  for (const c of clusters) {
    const { indexOffset, indexCount } = dag.clusters[c];
    indices.set(dag.indices.subarray(indexOffset, indexOffset + indexCount), at);
    at += indexCount;
  }
  return { error, clusters, indices };
}

/**
 * Up to `count` cuts (8 by default), finest first. Cut 0 is taken at error 0. Each further cut is taken at the
 * smallest group error whose cut keeps at most half the triangles of the previous one, so triangle counts fall
 * by about half a cut; the list ends when the coarsest cut (every root cluster) is reached.
 */
export function fixedErrorCuts(dag: ClusterLodDag, count = 8): FixedErrorCut[] {
  if (dag.fallbackReason !== null) return [];
  if (!(Number.isInteger(count) && count >= 1 && count <= 8)) throw new RangeError('Cluster LOD cuts: count must be an integer from 1 to 8');
  const errors = [...new Set(dag.groups.map(g => g.error))].sort((a, b) => a - b);
  const triangles = (e: number) => cutClusters(dag, e).reduce((n, c) => n + dag.clusters[c].indexCount / 3, 0);
  const cuts = [cutAt(dag, 0)];
  let previous = cuts[0].indices.length / 3, from = 0;
  while (cuts.length < count && from < errors.length) {
    // Triangle counts fall as the error grows, so the first error at or below half is found by bisection.
    let low = from, high = errors.length - 1;
    if (triangles(errors[high]) > previous / 2) {
      if (triangles(errors[high]) < previous) cuts.push(cutAt(dag, errors[high]));
      break;
    }
    while (low < high) {
      const mid = (low + high) >> 1;
      if (triangles(errors[mid]) <= previous / 2) high = mid; else low = mid + 1;
    }
    const cut = cutAt(dag, errors[low]);
    cuts.push(cut);
    previous = cut.indices.length / 3;
    from = low + 1;
  }
  return cuts;
}
