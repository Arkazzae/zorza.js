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
 * Leaf triangles whose boxes overlap the local box (min then max, as
 * heightfieldQuery takes it), written to out from 0; returns the count
 * (capped at out.length). stack is scratch space. The box is an array: six
 * doubles passed to a call that is not inlined are six boxed numbers.
 */
export function meshQuery(m: MeshData, box: Float64Array, out: Int32Array, stack: Int32Array): number {
  const x0 = box[0], y0 = box[1], z0 = box[2], x1 = box[3], y1 = box[4], z1 = box[5];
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

/** Contacts and casts share the same active-edge tolerance at seams. */
export function onActiveEdge(f: number, V: Float64Array, points: Float64Array, offset: number): boolean {
  if (f === 0) return false;
  // Barycentric coordinates of the point projected on the triangle plane.
  const px = points[offset], py = points[offset + 1], pz = points[offset + 2];
  const e0x = V[3] - V[0], e0y = V[4] - V[1], e0z = V[5] - V[2];
  const e1x = V[6] - V[0], e1y = V[7] - V[1], e1z = V[8] - V[2];
  const qx = px - V[0], qy = py - V[1], qz = pz - V[2];
  const d00 = e0x * e0x + e0y * e0y + e0z * e0z, d01 = e0x * e1x + e0y * e1y + e0z * e1z, d11 = e1x * e1x + e1y * e1y + e1z * e1z;
  const d20 = qx * e0x + qy * e0y + qz * e0z, d21 = qx * e1x + qy * e1y + qz * e1z;
  const den = d00 * d11 - d01 * d01;
  if (!(den > 0)) return false;
  const v = (d11 * d20 - d01 * d21) / den, wv = (d00 * d21 - d01 * d20) / den, u = 1 - v - wv;
  const eps = 0.02;
  // Edge k runs from vertex k to k+1: edge 0 (u, v), edge 1 (v, w), edge 2 (w, u).
  const onE0 = wv < eps, onE1 = u < eps, onE2 = v < eps;
  return (onE0 && (f & 1) !== 0) || (onE1 && (f & 2) !== 0) || (onE2 && (f & 4) !== 0);
}
