import type { ClusterLodBounds, ClusterLodMesh } from './types.ts';

export type Triangle = readonly [number, number, number];

export function triangleAt(indices: Uint32Array, id: number): Triangle {
  const offset = id * 3;
  return [indices[offset], indices[offset + 1], indices[offset + 2]];
}

export function triangleKey(a: number, b: number, c: number): string {
  const low = Math.min(a, b, c), high = Math.max(a, b, c);
  return `${low}:${a + b + c - low - high}:${high}`;
}

export function triangleNormal(p: Float32Array, a: number, b: number, c: number): Triangle {
  const ax = p[b * 3] - p[a * 3], ay = p[b * 3 + 1] - p[a * 3 + 1], az = p[b * 3 + 2] - p[a * 3 + 2];
  const bx = p[c * 3] - p[a * 3], by = p[c * 3 + 1] - p[a * 3 + 1], bz = p[c * 3 + 2] - p[a * 3 + 2];
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

export function uvArea(uv: Float32Array, a: number, b: number, c: number): number {
  return (uv[2 * b] - uv[2 * a]) * (uv[2 * c + 1] - uv[2 * a + 1])
    - (uv[2 * b + 1] - uv[2 * a + 1]) * (uv[2 * c] - uv[2 * a]);
}

interface Edge {
  readonly a: number;
  readonly b: number;
  readonly triangles: number[];
}

function edgesOf(triangles: readonly Triangle[]): Map<string, Edge> {
  const edges = new Map<string, Edge>();
  for (let id = 0; id < triangles.length; id++) {
    const tri = triangles[id];
    for (let k = 0; k < 3; k++) {
      const a = tri[k], b = tri[(k + 1) % 3];
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      const edge = edges.get(key);
      if (edge === undefined) edges.set(key, { a, b, triangles: [id] });
      else edge.triangles.push(id);
    }
  }
  return edges;
}

function buffersAreValid(mesh: ClusterLodMesh): void {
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
    if (!array.every(Number.isFinite)) throw new RangeError('Cluster LOD vertex attributes must be finite');
  }
  if (!mesh.indices.every(i => i < vertices)) throw new RangeError('Cluster LOD index outside vertex buffers');
}

/** Finds borders and any coincident vertex split. Exact source splits remain separate even with identical attributes. */
export function lockedVertices(triangles: readonly Triangle[], seams: ReadonlySet<number>): Set<number> {
  const locked = new Set<number>();
  for (const e of edgesOf(triangles).values()) {
    if (e.triangles.length !== 2 || seams.has(e.a)) locked.add(e.a);
    if (e.triangles.length !== 2 || seams.has(e.b)) locked.add(e.b);
  }
  return locked;
}

function splitVertices(positions: Float32Array, incident: ReadonlyMap<number, readonly number[]>): Set<number> {
  const seen = new Map<string, number>(), seams = new Set<number>();
  for (const v of incident.keys()) {
    const i = v * 3, key = `${positions[i]}:${positions[i + 1]}:${positions[i + 2]}`;
    const twin = seen.get(key);
    if (twin === undefined) seen.set(key, v);
    else { seams.add(v); seams.add(twin); }
  }
  return seams;
}

/** Separates malformed buffers from drawable geometry whose topology the simplifier cannot prove safe. */
export function inspectMesh(mesh: ClusterLodMesh): { triangles: Triangle[]; seams: Set<number>; fallbackReason: string | null } {
  buffersAreValid(mesh);
  const triangles = Array.from({ length: mesh.indices.length / 3 }, (_, id) => triangleAt(mesh.indices, id));
  const unsupported = (fallbackReason: string) => ({ triangles, seams: new Set<number>(), fallbackReason });
  if (triangles.length === 0) return unsupported('empty primitive');

  const keys = new Set<string>(), incident = new Map<number, number[]>();
  for (let id = 0; id < triangles.length; id++) {
    const [a, b, c] = triangles[id];
    const n = triangleNormal(mesh.positions, a, b, c);
    if (n[0] === 0 && n[1] === 0 && n[2] === 0) return unsupported('degenerate source triangle');
    const key = triangleKey(a, b, c);
    if (keys.has(key)) return unsupported('duplicate source triangle');
    keys.add(key);
    for (const v of triangles[id]) {
      const at = incident.get(v);
      if (at === undefined) incident.set(v, [id]);
      else at.push(id);
    }
  }

  const links = new Map<number, Map<number, number[]>>();
  for (const { a, b, triangles: ids } of edgesOf(triangles).values()) {
    if (ids.length > 2) return unsupported('non-manifold source edge');
    if (ids.length < 2) continue;
    const second = triangles[ids[1]];
    if (second[(second.indexOf(a) + 1) % 3] === b) return unsupported('inconsistent source winding');
    for (const v of [a, b]) {
      let map = links.get(v);
      if (map === undefined) links.set(v, map = new Map());
      for (let k = 0; k < 2; k++) {
        const neighbours = map.get(ids[k]);
        if (neighbours === undefined) map.set(ids[k], [ids[1 - k]]);
        else neighbours.push(ids[1 - k]);
      }
    }
  }
  for (const [v, ids] of incident) {
    if (ids.length < 2) continue;
    const reached = new Set([ids[0]]);
    const queue = [ids[0]], map = links.get(v);
    for (let k = 0; k < queue.length; k++) {
      for (const other of map?.get(queue[k]) ?? []) {
        if (!reached.has(other)) { reached.add(other); queue.push(other); }
      }
    }
    if (reached.size !== ids.length) return unsupported('disconnected source vertex fan');
  }

  return { triangles, seams: splitVertices(mesh.positions, incident), fallbackReason: null };
}

export function boundsOf(positions: Float32Array, triangles: readonly Triangle[]): ClusterLodBounds {
  if (triangles.length === 0) return { center: [0, 0, 0], radius: 0 };
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const tri of triangles) {
    for (const v of tri) {
      for (let axis = 0; axis < 3; axis++) {
        const p = positions[3 * v + axis];
        min[axis] = Math.min(min[axis], p);
        max[axis] = Math.max(max[axis], p);
      }
    }
  }
  const center: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  let radius = 0;
  for (const tri of triangles) {
    for (const v of tri) {
      radius = Math.max(radius, Math.hypot(positions[3 * v] - center[0], positions[3 * v + 1] - center[1], positions[3 * v + 2] - center[2]));
    }
  }
  return { center, radius: radius * (1 + 4 * Number.EPSILON) };
}
