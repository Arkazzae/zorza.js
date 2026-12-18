import type { ClusterLodMesh } from '../types.ts';

// Topology on typed arrays: open addressing keyed by vertex numbers, no strings, linear in triangles.

function mix(a: number, b: number, c: number): number {
  let h = Math.imul(a, 0x9e3779b1) ^ Math.imul(b ^ 0x5bd1e995, 0x85ebca77) ^ Math.imul(c ^ 0x27d4eb2f, 0xc2b2ae3d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  return (h ^ h >>> 12) >>> 0;
}

function capacityFor(entries: number): number {
  let capacity = 16;
  while (capacity < entries * 2) capacity *= 2;
  return capacity;
}

/** Throws on buffers that cannot describe a primitive. Drawable but unsupported topology is reported by sourceProblem. */
export function checkBuffers(mesh: ClusterLodMesh): void {
  if (!(mesh.positions instanceof Float32Array) || !(mesh.normals instanceof Float32Array)
    || !(mesh.uvs instanceof Float32Array) || !(mesh.indices instanceof Uint32Array)) {
    throw new TypeError('Cluster LOD requires Float32 positions, normals and UVs, and Uint32 indices');
  }
  const vertices = mesh.positions.length / 3;
  if (!Number.isInteger(vertices) || mesh.normals.length !== vertices * 3 || mesh.uvs.length !== vertices * 2 || mesh.indices.length % 3 !== 0) {
    throw new RangeError('Cluster LOD buffers must describe matching vertices and complete triangles');
  }
  if (!Number.isSafeInteger(mesh.material) || mesh.material < 0) throw new RangeError('Cluster LOD material must be a nonnegative integer');
  for (const array of [mesh.positions, mesh.normals, mesh.uvs]) {
    for (let i = 0; i < array.length; i++) if (!Number.isFinite(array[i])) throw new RangeError('Cluster LOD vertex attributes must be finite');
  }
  for (let i = 0; i < mesh.indices.length; i++) if (mesh.indices[i] >= vertices) throw new RangeError('Cluster LOD index outside vertex buffers');
}

/**
 * Maps every vertex used by a triangle to the lowest used vertex with an equal position (0 equals -0).
 * Unused vertices map to themselves.
 */
export function weldPositions(positions: Float32Array, indices: Uint32Array): Uint32Array {
  const count = positions.length / 3;
  const weld = new Uint32Array(count);
  for (let v = 0; v < count; v++) weld[v] = v;
  const used = new Uint8Array(count);
  for (let i = 0; i < indices.length; i++) used[indices[i]] = 1;
  const bits = new Uint32Array(positions.buffer, positions.byteOffset, positions.length);
  const capacity = capacityFor(count), mask = capacity - 1;
  const table = new Int32Array(capacity).fill(-1);
  const lane = (i: number) => bits[i] === 0x80000000 ? 0 : bits[i];
  for (let v = 0; v < count; v++) {
    if (!used[v]) continue;
    const o = 3 * v;
    for (let slot = mix(lane(o), lane(o + 1), lane(o + 2)) & mask; ; slot = (slot + 1) & mask) {
      const at = table[slot];
      if (at < 0) { table[slot] = v; break; }
      const p = 3 * at;
      if (positions[p] === positions[o] && positions[p + 1] === positions[o + 1] && positions[p + 2] === positions[o + 2]) {
        weld[v] = at;
        break;
      }
    }
  }
  return weld;
}

/** Vertices that share their position with another used vertex: attribute seams the simplifier must keep. */
export function seamVertices(weld: Uint32Array): Set<number> {
  const seams = new Set<number>();
  for (let v = 0; v < weld.length; v++) {
    if (weld[v] !== v) { seams.add(v); seams.add(weld[v]); }
  }
  return seams;
}

export interface Adjacency {
  /** For corner edge k of triangle t (corner k to corner k + 1), the triangle across it, or -1. */
  readonly across: Int32Array;
  /** Edge uses beyond the second. Such uses are left unlinked. */
  readonly nonManifold: number;
  /** Linked pairs that traverse their shared edge in the same direction. */
  readonly sameDirection: number;
}

/** Links triangles that share an edge. With a weld map, vertices are compared by position. */
export function triangleAdjacency(indices: ArrayLike<number>, weld: Uint32Array | null): Adjacency {
  const corners = indices.length - indices.length % 3;
  const capacity = capacityFor(corners), mask = capacity - 1;
  const keyLow = new Int32Array(capacity), keyHigh = new Int32Array(capacity), edge = new Int32Array(capacity).fill(-1);
  const across = new Int32Array(corners).fill(-1), linked = new Uint8Array(corners);
  let nonManifold = 0, sameDirection = 0;
  for (let h = 0; h < corners; h++) {
    const k = h % 3, t = h - k;
    const u = weld ? weld[indices[h]] : indices[h];
    const v = weld ? weld[indices[t + (k + 1) % 3]] : indices[t + (k + 1) % 3];
    const low = u < v ? u : v, high = u < v ? v : u;
    for (let slot = mix(low, high, 0) & mask; ; slot = (slot + 1) & mask) {
      const first = edge[slot];
      if (first < 0) { keyLow[slot] = low; keyHigh[slot] = high; edge[slot] = h; break; }
      if (keyLow[slot] !== low || keyHigh[slot] !== high) continue;
      if (linked[first]) { nonManifold++; break; }
      linked[first] = 1;
      linked[h] = 1;
      across[first] = t / 3;
      across[h] = (first - first % 3) / 3;
      const start = weld ? weld[indices[first]] : indices[first];
      if (start === u) sameDirection++;
      break;
    }
  }
  return { across, nonManifold, sameDirection };
}

/** Reasons the simplifier cannot prove a collapse safe, with the same wording as inspectMesh(). Null when supported. */
export function sourceProblem(mesh: ClusterLodMesh): string | null {
  const { positions: p, indices } = mesh;
  const triangles = indices.length / 3;
  if (triangles === 0) return 'empty primitive';
  for (let t = 0; t < triangles; t++) {
    const a = 3 * indices[3 * t], b = 3 * indices[3 * t + 1], c = 3 * indices[3 * t + 2];
    const ax = p[b] - p[a], ay = p[b + 1] - p[a + 1], az = p[b + 2] - p[a + 2];
    const bx = p[c] - p[a], by = p[c + 1] - p[a + 1], bz = p[c + 2] - p[a + 2];
    if (ay * bz - az * by === 0 && az * bx - ax * bz === 0 && ax * by - ay * bx === 0) return 'degenerate source triangle';
  }
  // Triangles over the same three vertices, in either winding.
  const capacity = capacityFor(triangles), mask = capacity - 1, table = new Int32Array(capacity).fill(-1);
  const sorted = (t: number, lane: number) => {
    const a = indices[3 * t], b = indices[3 * t + 1], c = indices[3 * t + 2];
    const low = Math.min(a, b, c), high = Math.max(a, b, c);
    return lane === 0 ? low : lane === 2 ? high : a + b + c - low - high;
  };
  for (let t = 0; t < triangles; t++) {
    const a = sorted(t, 0), b = sorted(t, 1), c = sorted(t, 2);
    for (let slot = mix(a, b, c) & mask; ; slot = (slot + 1) & mask) {
      const other = table[slot];
      if (other < 0) { table[slot] = t; break; }
      if (sorted(other, 0) === a && sorted(other, 1) === b && sorted(other, 2) === c) return 'duplicate source triangle';
    }
  }
  const { across, nonManifold, sameDirection } = triangleAdjacency(indices, null);
  if (nonManifold > 0) return 'non-manifold source edge';
  if (sameDirection > 0) return 'inconsistent source winding';
  // Corners around one vertex must form a single fan through shared edges.
  const corners = indices.length, parent = new Int32Array(corners);
  for (let c = 0; c < corners; c++) parent[c] = c;
  const find = (c: number) => {
    while (parent[c] !== c) { parent[c] = parent[parent[c]]; c = parent[c]; }
    return c;
  };
  for (let c = 0; c < corners; c++) {
    const k = c % 3, t = c - k, v = indices[c];
    // The two edges of this triangle that meet at the corner's vertex.
    for (let side = 0; side < 2; side++) {
      const other = across[t + (side === 0 ? k : (k + 2) % 3)];
      if (other < 0) continue;
      for (let j = 0; j < 3; j++) {
        if (indices[3 * other + j] !== v) continue;
        const a = find(c), b = find(3 * other + j);
        if (a !== b) parent[a] = b;
      }
    }
  }
  const fan = new Int32Array(p.length / 3).fill(-1);
  for (let c = 0; c < corners; c++) {
    const v = indices[c], root = find(c);
    if (fan[v] < 0) fan[v] = root;
    else if (fan[v] !== root) return 'disconnected source vertex fan';
  }
  return null;
}
