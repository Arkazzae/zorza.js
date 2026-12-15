import { boundsOf, inspectMesh, type Triangle } from './geometry.ts';
import { simplify } from './simplify.ts';
import type { ClusterLodMesh, ClusterLodNode, ClusterLodOptions, ClusterLodTree } from './types.ts';

/** Builds a deterministic fixed-border hierarchy offline. No vertex attributes are generated or modified. */
export function buildClusterLod(mesh: ClusterLodMesh, options: ClusterLodOptions = {}): ClusterLodTree {
  const leafTriangles = options.leafTriangles ?? 128, targetRatio = options.targetRatio ?? 0.5;
  if (!Number.isSafeInteger(leafTriangles) || leafTriangles < 1) throw new RangeError('Cluster LOD leafTriangles must be a positive integer');
  if (!(Number.isFinite(targetRatio) && targetRatio > 0 && targetRatio <= 1)) throw new RangeError('Cluster LOD targetRatio must be in (0, 1]');
  const maxError = options.maxError ?? Infinity;
  if (options.maxError !== undefined && !(Number.isFinite(maxError) && maxError >= 0)) throw new RangeError('Cluster LOD maxError must be finite and nonnegative');
  const { triangles, seams, fallbackReason } = inspectMesh(mesh);
  const all = Array.from({ length: triangles.length }, (_, id) => id);
  const original = {
    positions: mesh.positions, normals: mesh.normals, uvs: mesh.uvs, material: mesh.material, originalIndices: mesh.indices,
  };
  if (fallbackReason !== null) {
    const root: ClusterLodNode = {
      bounds: boundsOf(mesh.positions, triangles), children: [], error: 0,
      indexOffset: 0, indexCount: mesh.indices.length, sourceTriangles: Uint32Array.from(all),
    };
    return { ...original, nodes: [root], root: 0, indices: mesh.indices, fallbackReason };
  }

  const centroids = new Float64Array(triangles.length * 3);
  for (let id = 0; id < triangles.length; id++) {
    const [a, b, c] = triangles[id];
    for (let lane = 0; lane < 3; lane++) {
      const p = mesh.positions;
      centroids[id * 3 + lane] = (p[a * 3 + lane] + p[b * 3 + lane] + p[c * 3 + lane]) / 3;
    }
  }
  function split(ids: number[]): [number[], number[]] {
    const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
    for (const id of ids) {
      for (let lane = 0; lane < 3; lane++) {
        const c = centroids[id * 3 + lane];
        low[lane] = Math.min(low[lane], c);
        high[lane] = Math.max(high[lane], c);
      }
    }
    let axis = 0;
    for (let lane = 1; lane < 3; lane++) if (high[lane] - low[lane] > high[axis] - low[axis]) axis = lane;
    const order = ids.slice().sort((a, b) => centroids[3 * a + axis] - centroids[3 * b + axis] || a - b);
    const half = Math.floor(order.length / 2);
    return [order.slice(0, half), order.slice(half)];
  }

  const nodes: ClusterLodNode[] = [], cuts: Uint32Array[] = [];
  let length = 0;
  function build(ids: number[]): number {
    const source: Triangle[] = ids.map(id => triangles[id]);
    const children = ids.length <= leafTriangles ? [] : split(ids).map(build);
    const childCount = children.reduce((count, child) => count + nodes[child].indexCount, 0);
    const childError = children.reduce((largest, child) => Math.max(largest, nodes[child].error), 0);
    let indices: Uint32Array, error = childError;
    if (children.length === 0) {
      indices = Uint32Array.from(source.flat());
    } else {
      // Simplify from the source so internal child borders can disappear. If the constrained candidate does
      // not improve the child cut, retain that exact union, with its already established error.
      const candidate = simplify(mesh, source, seams, Math.max(1, Math.ceil(childCount / 3 * targetRatio)), maxError);
      if (candidate.indices.length < childCount) {
        indices = candidate.indices;
        error = Math.max(error, candidate.error);
      } else {
        indices = new Uint32Array(childCount);
        let at = 0;
        for (const child of children) {
          indices.set(cuts[child], at);
          at += cuts[child].length;
        }
      }
    }
    nodes.push({
      bounds: boundsOf(mesh.positions, source), error, children,
      indexOffset: length, indexCount: indices.length, sourceTriangles: Uint32Array.from(ids),
    });
    cuts.push(indices);
    length += indices.length;
    return nodes.length - 1;
  }
  const root = build(all);
  const indices = new Uint32Array(length);
  for (let id = 0; id < nodes.length; id++) indices.set(cuts[id], nodes[id].indexOffset);
  return { ...original, nodes, root, indices, fallbackReason: null };
}
