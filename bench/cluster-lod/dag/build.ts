import { boundsOf, type Triangle } from '../geometry.ts';
import type { ClusterLodBounds, ClusterLodMesh } from '../types.ts';
import { levelSurface } from './border.ts';
import { clusterScratch, splitClusters, type ClusterScratch } from './clusters.ts';
import { groupClusters } from './groups.ts';
import { checkBuffers, sourceProblem, weldPositions } from './mesh.ts';
import { simplifyGroup, type SimplifiedGroup, type VertexPool } from './simplify.ts';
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

/** The vertex arrays shared by every level: the source first, then the vertices each group creates. */
class Pool implements VertexPool {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  /** The lowest vertex with each vertex's position. */
  weld: Uint32Array;
  count: number;

  constructor(mesh: ClusterLodMesh, weld: Uint32Array) {
    this.count = mesh.positions.length / 3;
    const capacity = 2 * this.count + 1024;
    this.positions = new Float32Array(3 * capacity);
    this.normals = new Float32Array(3 * capacity);
    this.uvs = new Float32Array(2 * capacity);
    this.weld = new Uint32Array(capacity);
    this.positions.set(mesh.positions);
    this.normals.set(mesh.normals);
    this.uvs.set(mesh.uvs);
    this.weld.set(weld);
  }

  append(group: SimplifiedGroup): void {
    const added = group.weld.length, count = this.count + added;
    if (count > this.weld.length) {
      const capacity = 2 * count, grow = <T extends Float32Array | Uint32Array>(old: T, lanes: number): T => {
        const grown = new (old.constructor as new (n: number) => T)(lanes * capacity);
        grown.set(old);
        return grown;
      };
      this.positions = grow(this.positions, 3);
      this.normals = grow(this.normals, 3);
      this.uvs = grow(this.uvs, 2);
      this.weld = grow(this.weld, 1);
    }
    this.positions.set(group.positions, 3 * this.count);
    this.normals.set(group.normals, 3 * this.count);
    this.uvs.set(group.uvs, 2 * this.count);
    this.weld.set(group.weld, this.count);
    this.count = count;
  }
}

/**
 * Builds the cluster and group DAG of decision C1 offline. Each level groups the clusters that are still open,
 * merges every group, locks only its outer border, halves it with simplifyGroup() and splits the result into new
 * clusters. Source vertices are never modified; simplification places new vertices where the quadric metric
 * puts them and appends them to the shared vertex arrays.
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
  const sourceVertices = mesh.positions.length / 3;
  const fallbackReason = sourceProblem(mesh);
  if (fallbackReason !== null) {
    return {
      positions: mesh.positions, normals: mesh.normals, uvs: mesh.uvs, sourceVertices, material: mesh.material,
      originalIndices: mesh.indices, indices: mesh.indices, clusters: [], groups: [], levels: [], fallbackReason,
    };
  }

  const pool = new Pool(mesh, weldPositions(mesh.positions, mesh.indices));
  let scratch: ClusterScratch = clusterScratch(pool.weld.length);
  const clusters: Building[] = [], groups: ClusterLodDagGroup[] = [], levels: ClusterLodDagLevel[] = [];
  let simplifying = 0, measuring = 0, calls = 0;

  function emit(indices: Uint32Array, level: number, producedBy: number): number[] {
    if (scratch.stamp.length < pool.count) scratch = clusterScratch(pool.weld.length);
    const weld = pool.weld.subarray(0, pool.count);
    const split = splitClusters(indices, pool.positions, weld, maxTriangles, maxVertices, scratch);
    const ids: number[] = [];
    for (let p = 0; p + 1 < split.offsets.length; p++) {
      const first = split.offsets[p], count = split.offsets[p + 1] - first;
      const own = new Uint32Array(count * 3);
      for (let i = 0; i < count; i++) own.set(indices.subarray(3 * split.items[first + i], 3 * split.items[first + i] + 3), 3 * i);
      ids.push(clusters.length);
      clusters.push({
        indices: own, vertexCount: split.vertexCounts[p], bounds: boundsOf(pool.positions, triangles(own)),
        level, producedBy, belongsTo: -1,
      });
    }
    return ids;
  }

  let open = emit(mesh.indices, 0, -1);
  const parentless: number[] = [];
  // Vertices created by the groups of one level; they belong to the next level's clusters.
  let addedForNext = 0;
  for (let level = 0; ; level++) {
    let count = 0;
    for (const id of open) count += clusters[id].indices.length / 3;
    const record: Mutable<ClusterLodDagLevel> = {
      clusters: open.length, triangles: count, groups: 0, reducedGroups: 0, reducedTriangles: 0, rootTriangles: 0,
      addedVertices: addedForNext,
    };
    levels.push(record);
    addedForNext = 0;
    if (open.length <= 2) { record.rootTriangles = count; break; }
    const weld = pool.weld.subarray(0, pool.count);
    const centroids = new Float64Array(open.length * 3);
    open.forEach((id, i) => centroids.set(clusters[id].bounds.center, 3 * i));
    const parts = groupClusters(open.map(id => clusters[id].indices), centroids, weld, preferred, MIN_GROUP_CLUSTERS, MAX_GROUP_CLUSTERS);
    // Borders are measured against everything drawn at this level, including clusters that stopped below.
    const borderOf = levelSurface([...open, ...parentless].map(id => clusters[id].indices), weld);
    const next: number[] = [];
    for (let g = 0; g + 1 < parts.offsets.length; g++) {
      const local = parts.items.subarray(parts.offsets[g], parts.offsets[g + 1]), members = Array.from(local, i => open[i]);
      let own = 0;
      for (const id of members) own += clusters[id].indices.length / 3;
      const source = new Uint32Array(3 * own);
      for (let id = 0, at = 0; id < members.length; id++) { source.set(clusters[members[id]].indices, at); at += clusters[members[id]].indices.length; }
      const { border } = borderOf(local);
      record.groups++;
      const before = performance.now();
      const reduced = simplifyGroup({ pool, weld: pool.weld, triangles: source, locked: border, target: Math.ceil(own / 2) });
      calls++;
      simplifying += performance.now() - before;
      measuring += reduced.measureMilliseconds;
      if (reduced.indices.length / 3 > stopRatio * own) {
        // The group stops: its clusters keep no parent and stay drawable at any distance. Its new vertices are dropped.
        record.rootTriangles += own;
        for (const id of members) parentless.push(id);
        continue;
      }
      record.reducedGroups++;
      record.reducedTriangles += own;
      const firstVertex = pool.count;
      pool.append(reduced);
      addedForNext += reduced.weld.length;
      const id = groups.length, children = new Set<number>(), spheres: ClusterLodBounds[] = [];
      // The output is within reduced.error of the input clusters, and they are within their own errors of the source,
      // so the sum bounds the distance to the source both ways. The larger of the two alone does not: on the ridge,
      // the root's 144 triangles lie 1.00 from the source where the larger term is 0.83.
      let below = 0;
      for (const member of members) {
        const producer = clusters[member].producedBy;
        if (producer < 0) spheres.push(clusters[member].bounds);
        else if (!children.has(producer)) {
          children.add(producer);
          spheres.push(groups[producer].bounds);
          below = Math.max(below, groups[producer].error);
        }
        clusters[member].belongsTo = id;
      }
      const error = reduced.error + below;
      const outputs = emit(reduced.indices, level + 1, id);
      // New vertices may lie outside the spheres below, so the group sphere encloses its outputs as well.
      for (const output of outputs) spheres.push(clusters[output].bounds);
      groups.push({
        level, bounds: enclosingSphere(spheres), error, simplifyError: reduced.error, simplifyLowerError: reduced.lowerError,
        firstVertex, addedVertices: reduced.weld.length,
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
    options.timing.measureMilliseconds = measuring;
  }
  return {
    positions: pool.positions.slice(0, 3 * pool.count), normals: pool.normals.slice(0, 3 * pool.count), uvs: pool.uvs.slice(0, 2 * pool.count),
    sourceVertices, material: mesh.material, indices, clusters: result, groups, levels, originalIndices: mesh.indices, fallbackReason: null,
  };
}
