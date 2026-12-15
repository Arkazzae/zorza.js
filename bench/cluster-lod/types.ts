/** A single indexed opaque primitive. Vertex positions and normals have three lanes, UVs have two. */
export interface ClusterLodMesh {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
  readonly material: number;
}

export interface ClusterLodOptions {
  /** Maximum source triangles per leaf. Default 128. */
  readonly leafTriangles?: number;
  /** Requested fraction of the combined child cuts per interior node, in (0, 1]. Default 0.5. */
  readonly targetRatio?: number;
  /** Optional maximum corresponding vertex displacement in object units. The builder may miss targetRatio to honour it. */
  readonly maxError?: number;
}

/** Object-space sphere enclosing the node's source triangles and every vertex used by its cut. */
export interface ClusterLodBounds {
  readonly center: readonly [number, number, number];
  readonly radius: number;
}

export interface ClusterLodNode {
  readonly bounds: ClusterLodBounds;
  /** Conservative surface displacement bound in object units, at least as large as every child's error. */
  readonly error: number;
  /** Indices into ClusterLodTree.nodes. Empty at full-detail leaves. Refinement replaces the parent with all children. */
  readonly children: readonly number[];
  /** Start and length in index elements, not bytes or triangles. */
  readonly indexOffset: number;
  readonly indexCount: number;
  /** IDs of the source triangles covered, indexing groups of three elements in originalIndices. */
  readonly sourceTriangles: Uint32Array;
}

export interface ClusterLodTree {
  readonly nodes: readonly ClusterLodNode[];
  readonly root: number;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly material: number;
  /** Concatenated complete node cuts. Indices refer to the common vertex arrays. */
  readonly indices: Uint32Array;
  /** The source draw order retained for the whole-mesh comparator and for audits. */
  readonly originalIndices: Uint32Array;
  /** A non-null reason means the only node draws the untouched original. Invalid buffers throw instead. */
  readonly fallbackReason: string | null;
}
