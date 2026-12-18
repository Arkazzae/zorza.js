// Decision C10: this benchmark uses a fixed-error cut of a mesh's cluster DAG as a GI proxy. The caller
// selects the cut and passes its geometry to the GI producer. The engine does not select a proxy automatically.
//
// The cut is gpu/cuts.ts's: every cluster whose producing group's error is at most the request and whose parent
// group's error is above it. Group errors never fall from a group to the groups built from it, so the cut is
// crack-free, and every point of it lies within its error of the source and every source point within it of the cut
// (dag/types.ts, ClusterLodDagGroup.error). That error is the largest group error not above the request, so it can be
// smaller than the request; it is what this function reports.
import type { ClusterLodDag } from '../../../src/cluster-lod/dag/types.ts';
import { cutAt } from '../gpu/cuts.ts';
import { boundingSphere } from '../quality/measure.ts';

/**
 * The triangle budget of one scene in this benchmark, all meshes together: the GI probe solver's limit when the tables in
 * README.md were measured. The solver takes 262,144 now (src/gi/producer.ts); the sweep keeps this budget.
 */
export const GI_MAX_TRIANGLES = 32_768;

/**
 * Largest tested fraction of the bounding radius that passes the 0.5 margin at 64 rays per probe on all eight
 * dense scenes, including every finer request. At 256 rays pass fraction: 2 ** -9.5 (about 1/724) instead.
 * See README.md for the sweep and the shared triangle budget. Check coarsened before relying on the bound.
 */
export const DEFAULT_PROXY_FRACTION = 1 / 128;

export interface ProxyOptions {
  /** Requested error as a fraction of the bounding-sphere radius, positive and finite. Default DEFAULT_PROXY_FRACTION. */
  readonly fraction?: number;
  /**
   * Most triangles the proxy may hold. Default GI_MAX_TRIANGLES; a caller that shares the solver's limit with other
   * meshes passes what is left of it.
   */
  readonly maxTriangles?: number;
}

/** A cut as one indexed mesh, in the DAG's object space. */
export interface ProxyMesh {
  /** Three f32 coordinates per vertex, copied from the DAG's vertex array. */
  readonly positions: Float32Array;
  /** Triangles over `positions`, in the cut's cluster order, with the source's winding. */
  readonly indices: Uint32Array;
  /** The DAG vertex each proxy vertex was copied from, so a later user can take its normal or UV from the DAG. */
  readonly vertices: Uint32Array;
  readonly triangles: number;
  /** Bounding-sphere radius of the source (quality/measure.ts's boundingSphere), the unit of `fraction`. */
  readonly radius: number;
  readonly fraction: number;
  /** fraction × radius. */
  readonly requestedError: number;
  /**
   * The error the cut reached: the largest error of the groups that produced its clusters, 0 for the source. Every
   * point of the proxy lies within it of the source surface and every source point within it of the proxy. Above
   * requestedError only when the triangle limit forced a coarser cut.
   */
  readonly error: number;
  /** True when the cut at the request held more than maxTriangles, so a coarser cut was taken. */
  readonly coarsened: boolean;
}

/** Triangles of the cut at error e, without building it. */
function cutTriangles(dag: ClusterLodDag, error: number): number {
  let count = 0;
  for (const c of dag.clusters) {
    const produced = c.producedBy < 0 ? 0 : dag.groups[c.producedBy].error;
    const belongs = c.belongsTo < 0 ? Infinity : dag.groups[c.belongsTo].error;
    if (produced <= error && belongs > error) count += c.indexCount / 3;
  }
  return count;
}

/** The DAG's triangles at `indices` as a compact mesh: vertices numbered in order of first use. */
function compact(dag: ClusterLodDag, indices: Uint32Array): { positions: Float32Array; indices: Uint32Array; vertices: Uint32Array } {
  const renumber = new Int32Array(dag.positions.length / 3).fill(-1), order: number[] = [];
  const out = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i];
    if (renumber[v] < 0) { renumber[v] = order.length; order.push(v); }
    out[i] = renumber[v];
  }
  const vertices = Uint32Array.from(order), positions = new Float32Array(3 * vertices.length);
  for (let n = 0; n < vertices.length; n++) positions.set(dag.positions.subarray(3 * vertices[n], 3 * vertices[n] + 3), 3 * n);
  return { positions, indices: out, vertices };
}

/**
 * The fixed-error cut at `fraction` of the mesh's bounding radius, as one mesh the GI solver takes. When that cut holds
 * more than `maxTriangles`, the finest coarser cut that fits is taken and `coarsened` is set; when even the coarsest
 * cut (the root clusters) does not fit, it throws. A DAG that fell back to the source (no clusters) gives the source
 * itself, at error 0, if it fits.
 */
export function proxyCut(dag: ClusterLodDag, options: ProxyOptions = {}): ProxyMesh {
  const fraction = options.fraction ?? DEFAULT_PROXY_FRACTION, maxTriangles = options.maxTriangles ?? GI_MAX_TRIANGLES;
  if (!(fraction > 0 && Number.isFinite(fraction))) throw new RangeError('Cluster LOD proxy: fraction must be positive and finite');
  if (!(Number.isInteger(maxTriangles) && maxTriangles >= 1)) throw new RangeError('Cluster LOD proxy: maxTriangles must be a positive integer');
  const { radius } = boundingSphere(dag.positions, dag.originalIndices);
  const requestedError = fraction * radius;
  if (dag.fallbackReason !== null) {
    const triangles = dag.originalIndices.length / 3;
    if (triangles > maxTriangles) {
      throw new RangeError(`Cluster LOD proxy: the mesh has no cluster DAG (${dag.fallbackReason}) and its ${triangles} triangles are above the limit of ${maxTriangles}`);
    }
    return { ...compact(dag, dag.originalIndices), triangles, radius, fraction, requestedError, error: 0, coarsened: false };
  }
  let at = requestedError, coarsened = false;
  if (cutTriangles(dag, at) > maxTriangles) {
    // Triangle counts fall as the error grows, so the smallest group error whose cut fits is found by bisection.
    const errors = [...new Set(dag.groups.map(g => g.error))].filter(e => e > requestedError).sort((a, b) => a - b);
    const coarsest = errors.length > 0 ? errors[errors.length - 1] : requestedError;
    const fewest = cutTriangles(dag, coarsest);
    if (fewest > maxTriangles) {
      throw new RangeError(`Cluster LOD proxy: the coarsest cut has ${fewest} triangles, above the limit of ${maxTriangles}`);
    }
    let low = 0, high = errors.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (cutTriangles(dag, errors[mid]) <= maxTriangles) high = mid; else low = mid + 1;
    }
    at = errors[low];
    coarsened = true;
  }
  const cut = cutAt(dag, at);
  let error = 0;
  for (const c of cut.clusters) {
    const g = dag.clusters[c].producedBy;
    if (g >= 0) error = Math.max(error, dag.groups[g].error);
  }
  return { ...compact(dag, cut.indices), triangles: cut.indices.length / 3, radius, fraction, requestedError, error, coarsened };
}
