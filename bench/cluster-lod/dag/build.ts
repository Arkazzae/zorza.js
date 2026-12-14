import { boundsOf, type Triangle } from '../geometry.ts';
import { simplify } from '../simplify.ts';
import type { ClusterLodBounds, ClusterLodMesh } from '../types.ts';
import { levelSurface, newBorderEdges } from './border.ts';
import { clusterScratch, splitClusters } from './clusters.ts';
import { groupClusters } from './groups.ts';
import { checkBuffers, seamVertices, sourceProblem, weldPositions } from './mesh.ts';
import type { ClusterLodDag, ClusterLodDagCluster, ClusterLodDagGroup, ClusterLodDagLevel, ClusterLodDagOptions } from './types.ts';

/** Group size limits of decision C1. */
export const MIN_GROUP_CLUSTERS = 8, MAX_GROUP_CLUSTERS = 32;

/** Relative growth that keeps a sphere of spheres enclosing after rounding in later projections. */
const SPHERE_SLACK = 1e-7;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface Building extends Mutable<Omit<ClusterLodDagCluster, 'indexOffset' | 'indexCount'>> {
  readonly indices: Uint32Array;
}

/** A sphere enclosing every given sphere, slightly enlarged. */
export function enclosingSphere(spheres: readonly ClusterLodBounds[]): ClusterLodBounds {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const { center, radius } of spheres) {
    for (let a = 0; a < 3; a++) {
      min[a] = Math.min(min[a], center[a] - radius);
      max[a] = Math.max(max[a], center[a] + radius);
    }
  }
  const center: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  let radius = 0;
  for (const s of spheres) {
    radius = Math.max(radius, Math.hypot(s.center[0] - center[0], s.center[1] - center[1], s.center[2] - center[2]) + s.radius);
  }
  return { center, radius: radius * (1 + SPHERE_SLACK) };
}

function triangles(indices: Uint32Array): Triangle[] {
  const result: Triangle[] = new Array(indices.length / 3);
  for (let t = 0; t < result.length; t++) result[t] = [indices[3 * t], indices[3 * t + 1], indices[3 * t + 2]];
  return result;
}

/**
 * Builds the cluster and group DAG of decision C1 offline. Each level groups the clusters that are still
 * open, merges every group, locks only its outer border, halves it with simplify() and splits the result
 * into new clusters. No vertex is created or modified: every cluster indexes the source vertex arrays.
 * simplify() is called unchanged; its seams argument carries the border locks (see border.ts).
 */
export function buildClusterLodDag(mesh: ClusterLodMesh, options: ClusterLodDagOptions = {}): ClusterLodDag {
  const maxTriangles = options.clusterTriangles ?? 128, maxVertices = options.clusterVertices ?? 256;
  const preferred = options.groupClusters ?? 16, stopRatio = options.stopRatio ?? 0.85;
  if (!Number.isInteger(maxTriangles) || maxTriangles < 1 || maxTriangles > 128) throw new RangeError('Cluster LOD clusterTriangles must be an integer from 1 to 128');
  if (!Number.isInteger(maxVertices) || maxVertices < 3 || maxVertices > 256) throw new RangeError('Cluster LOD clusterVertices must be an integer from 3 to 256');
  if (!Number.isInteger(preferred) || preferred < MIN_GROUP_CLUSTERS || preferred > MAX_GROUP_CLUSTERS) {
    throw new RangeError('Cluster LOD groupClusters must be an integer from 8 to 32');
  }
  if (!(stopRatio > 0 && stopRatio < 1)) throw new RangeError('Cluster LOD stopRatio must be in (0, 1)');
  const started = performance.now();
  checkBuffers(mesh);
  const base = { positions: mesh.positions, normals: mesh.normals, uvs: mesh.uvs, material: mesh.material, originalIndices: mesh.indices };
  const fallbackReason = sourceProblem(mesh);
  if (fallbackReason !== null) return { ...base, indices: mesh.indices, clusters: [], groups: [], levels: [], fallbackReason };

  const weld = weldPositions(mesh.positions, mesh.indices), seams = seamVertices(weld);
  const scratch = clusterScratch(mesh.positions.length / 3);
  const clusters: Building[] = [], groups: ClusterLodDagGroup[] = [], levels: ClusterLodDagLevel[] = [];
  let simplifying = 0, calls = 0;

  function emit(indices: Uint32Array, level: number, producedBy: number): number[] {
    const split = splitClusters(indices, mesh.positions, weld, maxTriangles, maxVertices, scratch);
    const ids: number[] = [];
    for (let p = 0; p + 1 < split.offsets.length; p++) {
      const first = split.offsets[p], count = split.offsets[p + 1] - first;
      const own = new Uint32Array(count * 3);
      for (let i = 0; i < count; i++) own.set(indices.subarray(3 * split.items[first + i], 3 * split.items[first + i] + 3), 3 * i);
      ids.push(clusters.length);
      clusters.push({
        indices: own, vertexCount: split.vertexCounts[p], bounds: boundsOf(mesh.positions, triangles(own)),
        level, producedBy, belongsTo: -1,
      });
    }
    return ids;
  }

  let open = emit(mesh.indices, 0, -1);
  const parentless: number[] = [];
  for (let level = 0; ; level++) {
    let count = 0;
    for (const id of open) count += clusters[id].indices.length / 3;
    const record: Mutable<ClusterLodDagLevel> = {
      clusters: open.length, triangles: count, groups: 0, reducedGroups: 0, reducedTriangles: 0, rootTriangles: 0,
    };
    levels.push(record);
    if (open.length <= 2) { record.rootTriangles = count; break; }
    const centroids = new Float64Array(open.length * 3);
    open.forEach((id, i) => centroids.set(clusters[id].bounds.center, 3 * i));
    const parts = groupClusters(open.map(id => clusters[id].indices), centroids, weld, preferred, MIN_GROUP_CLUSTERS, MAX_GROUP_CLUSTERS);
    // Borders are measured against everything drawn at this level, including clusters that stopped below.
    const borderOf = levelSurface([...open, ...parentless].map(id => clusters[id].indices), weld);
    const next: number[] = [];
    for (let g = 0; g + 1 < parts.offsets.length; g++) {
      const local = parts.items.subarray(parts.offsets[g], parts.offsets[g + 1]), members = Array.from(local, i => open[i]);
      const source: Triangle[] = [];
      for (const id of members) for (const tri of triangles(clusters[id].indices)) source.push(tri);
      const own = source.length, { border, locks, ring } = borderOf(local, seams);
      for (const tri of ring) source.push(tri);
      record.groups++;
      // An edge between two border vertices that the group lacks may be created on both sides of a border,
      // leaving two coincident slivers. simplify() cannot be told to avoid it, so retry with the interior
      // neighbours of its ends locked: their neighbourhoods then cannot change, and that edge cannot form
      // again. The third attempt locks the neighbours of every border vertex, which rules such edges out.
      let reduced: { indices: Uint32Array; error: number }, kept: Uint32Array;
      for (let attempt = 0; ; attempt++) {
        const before = performance.now();
        reduced = simplify(mesh, source, locks, Math.ceil(own / 2) + ring.length, Infinity);
        calls++;
        simplifying += performance.now() - before;
        kept = reduced.indices.subarray(0, reduced.indices.length - 3 * ring.length);
        const chords = newBorderEdges(source.slice(0, own), kept, border, weld);
        if (!chords.length) break;
        if (attempt === 2) throw new Error('Cluster LOD: an edge between border vertices formed with their neighbours locked');
        const ends = new Set<number>();
        if (attempt === 1) for (const v of border) ends.add(weld[v]);
        else for (const [a, b] of chords) ends.add(weld[a]).add(weld[b]);
        for (let t = 0; t < own; t++) {
          const tri = source[t];
          for (let k = 0; k < 3; k++) if (ends.has(weld[tri[k]])) for (const v of tri) locks.add(v);
        }
      }
      // Ring triangles have only locked vertices, so they come back unchanged and last.
      for (let t = 0; t < ring.length; t++) {
        for (let k = 0; k < 3; k++) {
          if (reduced.indices[kept.length + 3 * t + k] !== ring[t][k]) throw new Error('Cluster LOD: the simplifier changed a locked triangle');
        }
      }
      if (kept.length / 3 > stopRatio * own) {
        // The group stops: its clusters keep no parent and stay drawable at any distance.
        record.rootTriangles += own;
        for (const id of members) parentless.push(id);
        continue;
      }
      record.reducedGroups++;
      record.reducedTriangles += own;
      const id = groups.length, children = new Set<number>(), spheres: ClusterLodBounds[] = [];
      let error = reduced.error;
      for (const member of members) {
        const below = clusters[member].producedBy;
        if (below < 0) spheres.push(clusters[member].bounds);
        else if (!children.has(below)) {
          children.add(below);
          spheres.push(groups[below].bounds);
          error = Math.max(error, groups[below].error);
        }
        clusters[member].belongsTo = id;
      }
      const outputs = emit(kept, level + 1, id);
      groups.push({
        level, bounds: enclosingSphere(spheres), error, simplifyError: reduced.error,
        clusters: Uint32Array.from(members), outputs: Uint32Array.from(outputs), children: Uint32Array.from(children),
      });
      for (const output of outputs) next.push(output);
    }
    if (next.length === 0) break;
    open = next;
  }

  let length = 0;
  for (const c of clusters) length += c.indices.length;
  const indices = new Uint32Array(length), result: ClusterLodDagCluster[] = [];
  let offset = 0;
  for (const { indices: own, ...rest } of clusters) {
    indices.set(own, offset);
    result.push({ ...rest, indexOffset: offset, indexCount: own.length });
    offset += own.length;
  }
  if (options.timing) {
    options.timing.simplifyMilliseconds = simplifying;
    options.timing.totalMilliseconds = performance.now() - started;
    options.timing.simplifyCalls = calls;
  }
  return { ...base, indices, clusters: result, groups, levels, fallbackReason: null };
}
