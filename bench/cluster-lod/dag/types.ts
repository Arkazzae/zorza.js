import type { ClusterLodBounds } from '../types.ts';

export interface ClusterLodDagOptions {
  /** Maximum triangles per cluster, 1 to 128. Default 128. */
  readonly clusterTriangles?: number;
  /** Maximum distinct vertices per cluster, 3 to 256. Default 256. */
  readonly clusterVertices?: number;
  /** Preferred clusters per group, 8 to 32. Default 16. */
  readonly groupClusters?: number;
  /** A group stops when simplification keeps more than this fraction of its triangles. Default 0.85. */
  readonly stopRatio?: number;
  /** Filled in by the build when given. */
  readonly timing?: ClusterLodDagTiming;
}

export interface ClusterLodDagTiming {
  /** Time spent simplifying groups, including the error measurement. */
  simplifyMilliseconds: number;
  totalMilliseconds: number;
  /** Groups simplified: one call per group formed, including groups that stop. */
  simplifyCalls?: number;
  /** Part of simplifyMilliseconds spent bounding each group's surface distance. */
  measureMilliseconds?: number;
}

export interface ClusterLodDagCluster {
  /** Start and length in index elements of ClusterLodDag.indices. */
  readonly indexOffset: number;
  readonly indexCount: number;
  /** Distinct vertices referenced. */
  readonly vertexCount: number;
  /** Culling sphere of the cluster's own triangles. */
  readonly bounds: ClusterLodBounds;
  /** 0 for source triangles, one more than the level of the group inputs it was produced from. */
  readonly level: number;
  /** Group whose simplification produced this cluster, or -1 for a leaf (error 0). */
  readonly producedBy: number;
  /** Group this cluster is an input of, or -1 when no group reduced it (error Infinity). */
  readonly belongsTo: number;
}

export interface ClusterLodDagGroup {
  /** Level of the input clusters. */
  readonly level: number;
  /** Encloses the spheres of every group its clusters came from, and of its leaf inputs. */
  readonly bounds: ClusterLodBounds;
  /**
   * Object-space error: simplifyError plus the largest error of the groups below (0 when every input is a leaf).
   * An upper bound, in object units, on the two-sided distance between this group's output clusters and the source:
   * every point of an output cluster lies within it of the source surface, and every source point that an output
   * cluster replaces lies within it of that cluster. A cut's drawn surface is therefore within the largest error of
   * the groups that produced its clusters, both ways. Strictly larger than the error of every group below.
   */
  readonly error: number;
  /**
   * Error reported by the simplifier for this group alone: at least the two-sided distance between the group's input
   * triangles and its output triangles, in object units, and at most 1.1 times simplifyLowerError (or a millionth of
   * the group's extent when that is larger).
   */
  readonly simplifyError: number;
  /** A distance actually reached between the group's input and output triangles. */
  readonly simplifyLowerError: number;
  /** Vertices created by this group's simplification: firstVertex to firstVertex + addedVertices − 1. */
  readonly firstVertex: number;
  readonly addedVertices: number;
  /** Input clusters, replaced by the outputs once this group's error projects to at most τ. */
  readonly clusters: Uint32Array;
  /** Clusters split from the simplified group. */
  readonly outputs: Uint32Array;
  /** Distinct groups that produced the input clusters. Empty when every input is a leaf. */
  readonly children: Uint32Array;
}

export interface ClusterLodDagLevel {
  /** Clusters made at this level and their triangles. Level 0 holds the source. */
  readonly clusters: number;
  readonly triangles: number;
  /** Groups formed from this level's clusters, and how many of them reduced. */
  readonly groups: number;
  readonly reducedGroups: number;
  /** Input triangles of the groups that reduced; their outputs form the next level. */
  readonly reducedTriangles: number;
  /** Triangles left without a parent at this level: stopped groups, or the final level. */
  readonly rootTriangles: number;
  /** Vertices created by the groups whose outputs form this level. 0 at level 0. */
  readonly addedVertices: number;
}

export interface ClusterLodDag {
  /**
   * Vertex arrays shared by every cluster: the source vertices first, bit for bit, then the vertices created by
   * simplification, group by group in build order.
   */
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  /** Source vertices at the front of the vertex arrays. */
  readonly sourceVertices: number;
  readonly material: number;
  /** Concatenated cluster triangles, indexing the vertex arrays above. */
  readonly indices: Uint32Array;
  readonly clusters: readonly ClusterLodDagCluster[];
  readonly groups: readonly ClusterLodDagGroup[];
  readonly levels: readonly ClusterLodDagLevel[];
  /** The source draw order, kept for comparisons and audits. */
  readonly originalIndices: Uint32Array;
  /** A non-null reason means no clusters were built and the original draw is used. Invalid buffers throw instead. */
  readonly fallbackReason: string | null;
}
