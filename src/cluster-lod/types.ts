/** A single indexed opaque primitive. Vertex positions and normals have three lanes, UVs have two. */
export interface ClusterLodMesh {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
  readonly material: number;
}

/** Object-space sphere enclosing the node's source triangles and every vertex used by its cut. */
export interface ClusterLodBounds {
  readonly center: readonly [number, number, number];
  readonly radius: number;
}
