// The CPU side of GPU cluster selection: a Cluster LOD mesh of zorzajs/cluster-lod laid out for storage buffers, the
// scene's meshes and instances, and the cut computed on the CPU by the same rule the compute shader applies, which the
// page holds the GPU's answer to and the tests hold to the engine's own traversal (render/cluster-draws.ts).
//
// The rule, per cluster and with no traversal: draw it when the group that produced it is precise enough (or it is a
// source cluster) and the group that would consume it is not (or it is a root). It equals the top-down cut because a
// group's projected error never exceeds its consumer's: errors grow and spheres enclose up the hierarchy.

import type { ClusterMesh } from '../../src/cluster-lod/index.ts';
import { octDecodeSnorm16, VERTEX_OFFSET_NORMAL_TANGENT, VERTEX_OFFSET_UV, vertexStrideOf, dequantizeUnorm16 } from '../../src/asset/pack-codec.ts';

/** Floats per vertex: position, uv.x, normal, uv.y. */
export const VERTEX_FLOATS = 8;
/**
 * 32-bit words per cluster record: the producing group's sphere, the consuming group's sphere, the cluster's own sphere,
 * then producing error (−1 for a source cluster), consuming error (−1 for a root), first index and index count.
 */
export const CLUSTER_WORDS = 16;
/** Triangles a cluster holds at most: the visibility buffer keeps the triangle in 7 bits. */
export const CLUSTER_TRIANGLES = 128;

export interface MeshletMesh {
  readonly vertices: Float32Array;
  /** The mesh's index pool, over its vertices: the full-detail range, then the clusters' ranges. */
  readonly indices: Uint32Array;
  readonly clusters: ArrayBuffer;
  readonly clusterCount: number;
  /** Sphere about the mesh in its own space. */
  readonly bounds: readonly [number, number, number, number];
  readonly masked: boolean;
}

/** The mesh's vertices decoded, its index pool and a record per cluster. */
export function meshletMesh(mesh: ClusterMesh, masked = false): MeshletMesh {
  const lod = mesh.clusterLod;
  if (lod === undefined) throw new Error(`meshlets: ${mesh.name} has no hierarchy`);
  const stride = vertexStrideOf(mesh.layout), count = mesh.vertexCount;
  const bytes = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
  const vertices = new Float32Array(count * VERTEX_FLOATS), n = [0, 0, 0];
  for (let v = 0; v < count; v++) {
    const at = v * stride, o = v * VERTEX_FLOATS;
    for (let c = 0; c < 3; c++) vertices[o + c] = dequantizeUnorm16(bytes.getUint16(at + c * 2, true), mesh.aabbMin[c], mesh.aabbMax[c] - mesh.aabbMin[c]);
    octDecodeSnorm16(bytes.getInt16(at + VERTEX_OFFSET_NORMAL_TANGENT, true), bytes.getInt16(at + VERTEX_OFFSET_NORMAL_TANGENT + 2, true), n);
    vertices.set(n, o + 4);
    for (let c = 0; c < 2; c++) {
      vertices[o + (c === 0 ? 3 : 7)] = dequantizeUnorm16(bytes.getUint16(at + VERTEX_OFFSET_UV + c * 2, true), mesh.uvMin[c], mesh.uvMax[c] - mesh.uvMin[c]);
    }
  }
  const pool = mesh.indexFormat === 'uint16'
    ? new Uint16Array(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength / 2)
    : new Uint32Array(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength / 4);

  const table = lod.clusters, groups = lod.groups, clusterCount = table.length / 4;
  // The whole pool, the full-detail range first, as the engine holds it.
  const indices = Uint32Array.from(pool);
  const records = new ArrayBuffer(clusterCount * CLUSTER_WORDS * 4), f = new Float32Array(records), u = new Uint32Array(records);
  for (let k = 0; k < clusterCount; k++) {
    const producer = table[k * 4], consumer = table[k * 4 + 1], start = table[k * 4 + 2], length = table[k * 4 + 3], o = k * CLUSTER_WORDS;
    if (length > CLUSTER_TRIANGLES * 3) throw new Error(`meshlets: cluster ${k} has ${length / 3} triangles; ${CLUSTER_TRIANGLES} fit`);
    for (const [group, at] of [[producer, 0], [consumer, 4]] as const) if (group >= 0) f.set(groups.subarray(group * 5, group * 5 + 4), o + at);
    let lx = Infinity, ly = Infinity, lz = Infinity, hx = -Infinity, hy = -Infinity, hz = -Infinity;
    for (let i = start; i < start + length; i++) {
      const v = indices[i] * VERTEX_FLOATS;
      lx = Math.min(lx, vertices[v]); ly = Math.min(ly, vertices[v + 1]); lz = Math.min(lz, vertices[v + 2]);
      hx = Math.max(hx, vertices[v]); hy = Math.max(hy, vertices[v + 1]); hz = Math.max(hz, vertices[v + 2]);
    }
    const cx = (lx + hx) / 2, cy = (ly + hy) / 2, cz = (lz + hz) / 2;
    let r = 0;
    for (let i = start; i < start + length; i++) {
      const v = indices[i] * VERTEX_FLOATS;
      r = Math.max(r, Math.hypot(vertices[v] - cx, vertices[v + 1] - cy, vertices[v + 2] - cz));
    }
    f.set([cx, cy, cz, r * 1.0001], o + 8);
    f[o + 12] = producer < 0 ? -1 : groups[producer * 5 + 4];
    f[o + 13] = consumer < 0 ? -1 : groups[consumer * 5 + 4];
    u[o + 14] = start;
    u[o + 15] = length;
  }
  const lo = mesh.aabbMin, hi = mesh.aabbMax;
  const bounds = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2] as const;
  return { vertices, indices, clusters: records, clusterCount, bounds, masked };
}

/** One instance: position, uniform scale and unit quaternion, the layout of the engine's transforms. */
export interface MeshletInstance {
  readonly mesh: number;
  readonly position: readonly [number, number, number];
  readonly scale: number;
  readonly quaternion: readonly [number, number, number, number];
}

/** What the error is projected with: the engine's factors (render/cluster-draws.ts). */
export interface CutView {
  readonly eye: ArrayLike<number>;
  /** The view matrix, column-major. */
  readonly view: ArrayLike<number>;
  readonly near: number;
  /** Pixels per unit at depth 1. */
  readonly factor: number;
}

export function errorFactor(width: number, height: number, fovY: number): number {
  return Math.max(height, width / (width / height)) / (2 * Math.tan(fovY / 2));
}

/** The cluster indices of one instance's cut at `pixelError`, ascending. */
export function cut(mesh: MeshletMesh, instance: MeshletInstance, view: CutView, pixelError: number, out: number[] = []): number[] {
  out.length = 0;
  const f = new Float32Array(mesh.clusters), [px, py, pz] = instance.position, s = instance.scale;
  const [qx, qy, qz, qw] = instance.quaternion;
  // The eye and the forward axis in instance coordinates, turned by the inverse rotation.
  const rotate = (x: number, y: number, z: number): number[] => {
    const a = -qx, b = -qy, c = -qz, d = qw;
    const u = 2 * (b * z - c * y), v = 2 * (c * x - a * z), w = 2 * (a * y - b * x);
    return [x + d * u + b * w - c * v, y + d * v + c * u - a * w, z + d * w + a * v - b * u];
  };
  const eye = rotate(view.eye[0] - px, view.eye[1] - py, view.eye[2] - pz), forward = rotate(-view.view[2], -view.view[6], -view.view[10]);
  const precise = (o: number, error: number): boolean => {
    const x = f[o] * s - eye[0], y = f[o + 1] * s - eye[1], z = f[o + 2] * s - eye[2], radius = f[o + 3] * s;
    const depth = x * forward[0] + y * forward[1] + z * forward[2], closest = depth - radius;
    const lateral = Math.sqrt(Math.max(0, x * x + y * y + z * z - depth * depth)) + radius;
    return closest > view.near && error * s * view.factor * Math.sqrt(1 + (lateral / closest) ** 2) <= pixelError * closest;
  };
  for (let k = 0; k < mesh.clusterCount; k++) {
    const o = k * CLUSTER_WORDS;
    if (f[o + 12] >= 0 && !precise(o, f[o + 12])) continue;
    if (f[o + 13] >= 0 && precise(o + 4, f[o + 13])) continue;
    out.push(k);
  }
  return out;
}

/**
 * The overflow rule of the compute pass: with `counts[k]` clusters at pixel error × 2^k, the smallest k whose cut fits
 * `capacity`, else the last one (whose excess is dropped).
 */
export function fittingLevel(counts: ArrayLike<number>, capacity: number): number {
  for (let k = 0; k < counts.length; k++) if (counts[k] <= capacity) return k;
  return counts.length - 1;
}
