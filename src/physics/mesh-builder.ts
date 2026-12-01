// Static triangle mesh builder (setup time): per-triangle normals,
// active-edge flags and the bounding volume hierarchy used by mesh.ts.
//
// An edge is "active" when the two triangles sharing it meet at a convex
// angle above a threshold (or it is a boundary edge). Contacts against
// inactive edges use the face normal instead, so objects sliding over a flat
// or concave seam do not catch on the internal edge.

import { fail } from '../core/assert.ts';
import { cos } from './math.ts';
import { Shape, SHAPE_MESH } from './shapes.ts';
import type { MeshData } from './mesh.ts';

export interface MeshOptions {
  /** Dihedral angle (rad) below which a convex edge counts as flat. Default 0.05. */
  activeEdgeAngle?: number;
  /** Triangles per BVH leaf. Default 4. */
  leafSize?: number;
}

/** Builds a static triangle mesh shape (setup time). */
export function triangleMesh(vertices: ArrayLike<number>, indices: ArrayLike<number>, options: MeshOptions = {}): Shape {
  const vc = Math.floor(vertices.length / 3), tc = Math.floor(indices.length / 3);
  if (tc === 0) fail('physics: a mesh needs at least one triangle');
  const V = Float64Array.from(vertices as ArrayLike<number>);
  const I = Int32Array.from(indices as ArrayLike<number>);
  for (let i = 0; i < I.length; i++) if (I[i] < 0 || I[i] >= vc) fail(`physics: mesh index ${I[i]} out of range`);
  const N = new Float64Array(3 * tc);
  for (let t = 0; t < tc; t++) {
    const a = 3 * I[3 * t], b = 3 * I[3 * t + 1], c = 3 * I[3 * t + 2];
    const ux = V[b] - V[a], uy = V[b + 1] - V[a + 1], uz = V[b + 2] - V[a + 2];
    const vx = V[c] - V[a], vy = V[c + 1] - V[a + 1], vz = V[c + 2] - V[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (l > 0) { nx /= l; ny /= l; nz /= l; }
    N[3 * t] = nx; N[3 * t + 1] = ny; N[3 * t + 2] = nz;
  }
  // Active edges from triangle adjacency.
  const threshold = cos(options.activeEdgeAngle ?? 0.05);
  const edgeMap = new Map<number, number>();
  for (let t = 0; t < tc; t++) for (let k = 0; k < 3; k++) {
    const a = I[3 * t + k], b = I[3 * t + (k + 1) % 3];
    edgeMap.set(a * vc + b, 3 * t + k);
  }
  const flags = new Uint8Array(tc);
  for (let t = 0; t < tc; t++) for (let k = 0; k < 3; k++) {
    const a = I[3 * t + k], b = I[3 * t + (k + 1) % 3];
    const twin = edgeMap.get(b * vc + a);
    if (twin === undefined) { flags[t] |= 1 << k; continue; }
    const s = Math.floor(twin / 3);
    const dot = N[3 * t] * N[3 * s] + N[3 * t + 1] * N[3 * s + 1] + N[3 * t + 2] * N[3 * s + 2];
    if (dot > threshold) continue;
    // Convex if the neighbour's far vertex lies behind this triangle.
    const far = I[3 * s + (twin % 3 + 2) % 3];
    const side = N[3 * t] * (V[3 * far] - V[3 * a]) + N[3 * t + 1] * (V[3 * far + 1] - V[3 * a + 1]) + N[3 * t + 2] * (V[3 * far + 2] - V[3 * a + 2]);
    if (side < 0) flags[t] |= 1 << k;
  }
  // BVH: top-down median split on the widest centroid axis.
  const leafSize = options.leafSize ?? 4;
  const order = new Int32Array(tc);
  for (let t = 0; t < tc; t++) order[t] = t;
  const cent = new Float64Array(3 * tc);
  for (let t = 0; t < tc; t++) for (let k = 0; k < 3; k++) cent[3 * t + k] = (V[3 * I[3 * t] + k] + V[3 * I[3 * t + 1] + k] + V[3 * I[3 * t + 2] + k]) / 3;
  const boxes: number[] = [], na: number[] = [], nb: number[] = [];
  const build = (start: number, end: number): number => {
    const node = na.length;
    na.push(0); nb.push(0);
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let i = start; i < end; i++) {
      const t = order[i];
      for (let k = 0; k < 3; k++) {
        const v = 3 * I[3 * t + k];
        x0 = Math.min(x0, V[v]); y0 = Math.min(y0, V[v + 1]); z0 = Math.min(z0, V[v + 2]);
        x1 = Math.max(x1, V[v]); y1 = Math.max(y1, V[v + 1]); z1 = Math.max(z1, V[v + 2]);
      }
      cx0 = Math.min(cx0, cent[3 * t]); cy0 = Math.min(cy0, cent[3 * t + 1]); cz0 = Math.min(cz0, cent[3 * t + 2]);
      cx1 = Math.max(cx1, cent[3 * t]); cy1 = Math.max(cy1, cent[3 * t + 1]); cz1 = Math.max(cz1, cent[3 * t + 2]);
    }
    boxes.push(x0, y0, z0, x1, y1, z1);
    if (end - start <= leafSize) { na[node] = -1 - start; nb[node] = end - start; return node; }
    const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const sub = Array.from(order.subarray(start, end)).sort((p, q) => cent[3 * p + axis] - cent[3 * q + axis] || p - q);
    order.set(sub, start);
    const mid = (start + end) >> 1;
    const l = build(start, mid), r = build(mid, end);
    na[node] = l; nb[node] = r;
    return node;
  };
  build(0, tc);
  const data: MeshData = {
    vertexCount: vc, vertices: V, triangleCount: tc, indices: I, normals: N, edgeFlags: flags,
    nodeBox: Float64Array.from(boxes), nodeA: Int32Array.from(na), nodeB: Int32Array.from(nb), nodeCount: na.length, triOrder: order,
  };
  const s = new Shape(SHAPE_MESH);
  s.mesh = data;
  const b = s.localAabb;
  for (let k = 0; k < 6; k++) b[k] = data.nodeBox[k];
  let r = 0;
  for (let i = 0; i < vc; i++) r = Math.max(r, Math.sqrt(V[3 * i] * V[3 * i] + V[3 * i + 1] * V[3 * i + 1] + V[3 * i + 2] * V[3 * i + 2]));
  s.boundingRadius = r;
  return s;
}

