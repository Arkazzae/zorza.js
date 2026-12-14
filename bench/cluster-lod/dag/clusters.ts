import { grow, type Parts } from './grow.ts';
import { triangleAdjacency } from './mesh.ts';

/** Reused across calls. stamp holds one entry per source vertex. */
export interface ClusterScratch {
  readonly stamp: Int32Array;
  mark: number;
}

export function clusterScratch(vertices: number): ClusterScratch {
  return { stamp: new Int32Array(vertices).fill(-1), mark: 0 };
}

export interface ClusterSplit extends Parts {
  /** Distinct vertices per cluster. */
  readonly vertexCounts: Uint32Array;
}

/**
 * Splits flat triangles into clusters of at most maxTriangles triangles and maxVertices distinct vertices by
 * greedy growth over shared edges. Edges are matched by position through weld, so clusters cross UV seams.
 * Returned items are triangle numbers within `indices`.
 */
export function splitClusters(
  indices: Uint32Array, positions: Float32Array, weld: Uint32Array,
  maxTriangles: number, maxVertices: number, scratch: ClusterScratch,
): ClusterSplit {
  const count = indices.length / 3;
  const { across } = triangleAdjacency(indices, weld);
  const offsets = new Uint32Array(count + 1);
  for (let t = 0; t < count; t++) {
    let links = 0;
    for (let k = 0; k < 3; k++) if (across[3 * t + k] >= 0) links++;
    offsets[t + 1] = offsets[t] + links;
  }
  const targets = new Uint32Array(offsets[count]), weights = new Uint32Array(offsets[count]).fill(1);
  const centroids = new Float64Array(count * 3);
  for (let t = 0, at = 0; t < count; t++) {
    for (let k = 0; k < 3; k++) {
      if (across[3 * t + k] >= 0) targets[at++] = across[3 * t + k];
      const v = 3 * indices[3 * t + k];
      for (let a = 0; a < 3; a++) centroids[3 * t + a] += positions[v + a] / 3;
    }
  }

  const { stamp } = scratch;
  const vertexCounts: number[] = [];
  let vertices = 0, opened = 0;
  const fresh = (t: number) => {
    let n = 0;
    for (let k = 0; k < 3; k++) if (stamp[indices[3 * t + k]] !== scratch.mark) n++;
    return n;
  };
  const parts = grow({ count, centroids, offsets, targets, weights }, {
    preferred: maxTriangles,
    maximum: maxTriangles,
    minimum: maxTriangles,
    cost(t) {
      const n = fresh(t);
      return vertices + n <= maxVertices ? n : -1;
    },
    open() {
      if (opened++) vertexCounts.push(vertices);
      scratch.mark++;
      vertices = 0;
    },
    add(t) {
      for (let k = 0; k < 3; k++) {
        const v = indices[3 * t + k];
        if (stamp[v] !== scratch.mark) { stamp[v] = scratch.mark; vertices++; }
      }
    },
  });
  if (count > 0) vertexCounts.push(vertices);
  return { ...parts, vertexCounts: Uint32Array.from(vertexCounts) };
}
