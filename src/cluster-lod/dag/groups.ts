import { grow, type Parts } from './grow.ts';
import { triangleAdjacency } from './mesh.ts';

/**
 * Groups clusters by greedy growth over cluster adjacency. Two clusters are adjacent when they share an edge
 * by position, weighted by the number of shared edges, so dense borders locked at the level below are the
 * first to become group interiors. A group whose neighbours run out closes; one left below the minimum joins
 * the group it shares the most edges with, or the nearest group when none fits. Items are positions in
 * `clusters`.
 */
export function groupClusters(
  clusters: readonly Uint32Array[], centroids: Float64Array, weld: Uint32Array, preferred: number, minimum: number, maximum: number,
): Parts {
  const count = clusters.length;
  let length = 0;
  for (const c of clusters) length += c.length;
  const flat = new Uint32Array(length), owner = new Uint32Array(length / 3);
  for (let c = 0, at = 0; c < count; c++) {
    flat.set(clusters[c], at);
    owner.fill(c, at / 3, (at + clusters[c].length) / 3);
    at += clusters[c].length;
  }
  const { across } = triangleAdjacency(flat, weld);
  const mark = new Int32Array(count).fill(-1), shared = new Uint32Array(count);
  const offsets = new Uint32Array(count + 1), targets: number[] = [], weights: number[] = [];
  for (let c = 0, t = 0; c < count; c++) {
    const first = targets.length, end = t + clusters[c].length / 3;
    for (; t < end; t++) {
      for (let k = 0; k < 3; k++) {
        const other = across[3 * t + k];
        if (other < 0) continue;
        const d = owner[other];
        if (d === c) continue;
        if (mark[d] !== c) { mark[d] = c; shared[d] = 0; targets.push(d); }
        shared[d]++;
      }
    }
    for (let e = first; e < targets.length; e++) weights.push(shared[targets[e]]);
    offsets[c + 1] = targets.length;
  }
  return grow({ count, centroids, offsets, targets: Uint32Array.from(targets), weights: Uint32Array.from(weights) }, { preferred, minimum, maximum, mergeNearest: true });
}
