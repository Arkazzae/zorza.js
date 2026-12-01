// Static triangle meshes: the data layout and the BVH query used by the
// narrow phase. Building a mesh (normals, active edges, BVH) is in
// mesh-builder.ts, which runs at setup and is not part of the step path.

export interface MeshData {
  vertexCount: number;
  /** x, y, z per vertex (shape frame). */
  vertices: Float64Array;
  triangleCount: number;
  /** Three vertex indices per triangle, counter-clockwise seen from the solid side's outside. */
  indices: Int32Array;
  /** Unit normal per triangle. */
  normals: Float64Array;
  /** Bit k set: edge k (vertex k → k+1) is active. */
  edgeFlags: Uint8Array;
  /** BVH node boxes: minX, minY, minZ, maxX, maxY, maxZ. */
  nodeBox: Float64Array;
  /** Internal node: left child (≥ 0) and right child. Leaf: −1 − first index into triOrder, and the count. */
  nodeA: Int32Array;
  nodeB: Int32Array;
  nodeCount: number;
  /** Triangles in leaf order. */
  triOrder: Int32Array;
}

/**
 * Leaf triangles whose boxes overlap the local box, written to out from 0;
 * returns the count (capped at out.length). stack is scratch space.
 */
export function meshQuery(m: MeshData, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: Int32Array, stack: Int32Array): number {
  let n = 0, sp = 0;
  stack[sp++] = 0;
  const B = m.nodeBox;
  while (sp > 0) {
    const node = stack[--sp], o = 6 * node;
    if (B[o] > x1 || B[o + 3] < x0 || B[o + 1] > y1 || B[o + 4] < y0 || B[o + 2] > z1 || B[o + 5] < z0) continue;
    const a = m.nodeA[node];
    if (a < 0) {
      const first = -1 - a, count = m.nodeB[node];
      for (let i = 0; i < count && n < out.length; i++) out[n++] = m.triOrder[first + i];
    } else if (sp + 2 <= stack.length) {
      stack[sp++] = a; stack[sp++] = m.nodeB[node];
    }
  }
  return n;
}
