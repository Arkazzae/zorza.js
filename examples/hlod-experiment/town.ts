// A town of unique buildings in districts, and the two ways a far district can be drawn: each building's own coarse
// cut, or one proxy of the whole district (experiment, plan 0.9.0 V3). Both cuts come from the same builder at the
// same object-space error, so both keep the silhouette within it. The record is docs/development/experiments/hlod.md.
import { buildClusterMesh, type ClusterMesh } from '../../src/cluster-lod/index.ts';
import { meshIndices } from '../../src/cluster-lod/mesh.ts';
import { clusterIndices } from '../../src/core/cluster-lod.ts';

export const DISTRICTS = 16, BUILDINGS = 36;
/** Metres between buildings of a district, and between district corners. */
const PLOT = 14, BLOCK = 100;

export interface Geometry {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
}

function random(seed: number): () => number {
  let x = seed | 0 || 1;
  return () => {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

/** A closed tower with `across` quads along each edge of each face, its walls in relief: 12 · across² triangles. */
export function building(seed: number, across = 10): Geometry {
  const next = random(seed * 2654435761);
  const size = [6 + 4 * next(), 8 + 24 * next() * next(), 6 + 4 * next()], phase = [next() * 6, next() * 6];
  const positions: number[] = [], indices: number[] = [], at = new Map<string, number>();
  // Welded on the integer lattice of the box's surface.
  const vertex = (c: number[]) => {
    const key = c.join();
    let v = at.get(key);
    if (v === undefined) {
      v = positions.length / 3;
      at.set(key, v);
      const p = c.map((n, a) => (n / across - (a === 1 ? 0 : 0.5)) * size[a]);
      // Window ledges: the walls move in and out with height, the roof stays flat.
      const relief = 0.25 * Math.sin(p[1] * 2.1 + phase[0]) * Math.sin((p[0] + p[2]) * 1.7 + phase[1]);
      for (const a of [0, 2]) if (c[a] === 0 || c[a] === across) p[a] += c[a] === 0 ? -relief : relief;
      positions.push(p[0], p[1], p[2]);
    }
    return v;
  };
  for (let axis = 0; axis < 3; axis++) {
    for (const side of [0, across]) {
      const u = (axis + 1) % 3, v = (axis + 2) % 3;
      for (let j = 0; j < across; j++) {
        for (let i = 0; i < across; i++) {
          const corner = (di: number, dj: number) => {
            const c = [0, 0, 0];
            c[axis] = side; c[u] = i + di; c[v] = j + dj;
            return vertex(c);
          };
          const a = corner(0, 0), b = corner(1, 0), d = corner(1, 1), e = corner(0, 1);
          if (side) indices.push(a, b, d, a, d, e);
          else indices.push(a, d, b, a, e, d);
        }
      }
    }
  }
  return { positions: Float32Array.from(positions), normals: normalsOf(positions, indices), uvs: new Float32Array(positions.length / 3 * 2),
    indices: Uint32Array.from(indices) };
}

function normalsOf(p: readonly number[], indices: readonly number[]): Float32Array {
  const n = new Float32Array(p.length);
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3];
    const u = [0, 1, 2].map(k => p[b + k] - p[a + k]), v = [0, 1, 2].map(k => p[c + k] - p[a + k]);
    const x = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const i of [a, b, c]) for (let k = 0; k < 3; k++) n[i + k] += x[k];
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
  }
  return n;
}

/** Where building b of district d stands. */
export function place(d: number, b: number): [number, number, number] {
  const side = Math.sqrt(DISTRICTS), row = Math.sqrt(BUILDINGS);
  return [(d % side - side / 2) * BLOCK + (b % row) * PLOT, 0, -Math.floor(d / side) * BLOCK - Math.floor(b / row) * PLOT];
}

/** The buildings of district d in one mesh, in world space. */
export function district(d: number, buildings: readonly Geometry[]): Geometry {
  let vertices = 0, corners = 0;
  for (const g of buildings) { vertices += g.positions.length / 3; corners += g.indices.length; }
  const positions = new Float32Array(3 * vertices), normals = new Float32Array(3 * vertices), indices = new Uint32Array(corners);
  let v = 0, i = 0;
  buildings.forEach((g, b) => {
    const at = place(d, b);
    for (let k = 0; k < g.positions.length; k++) positions[3 * v + k] = g.positions[k] + at[k % 3];
    normals.set(g.normals, 3 * v);
    for (const index of g.indices) indices[i++] = v + index;
    v += g.positions.length / 3;
  });
  return { positions, normals, uvs: new Float32Array(2 * vertices), indices };
}

/**
 * The cut of the geometry's hierarchy at object-space `error` as a mesh of its own, holding only the vertices it uses:
 * what would have to stay resident to draw it. `quantisation` is the widest step of the packed positions.
 */
export function coarseCut(name: string, source: Geometry, error: number): { mesh: ClusterMesh; triangles: number; bytes: number; quantisation: number } {
  const full = buildClusterMesh({ name, ...source }, { pixelError: 1 });
  const ids = full.clusterLod ? clusterIndices(full.clusterLod, meshIndices(full), error)
    : Uint32Array.from(meshIndices(full));
  const remap = new Int32Array(full.vertexCount).fill(-1), used: number[] = [];
  const indices = new Uint32Array(ids.length);
  for (let i = 0; i < ids.length; i++) {
    if (remap[ids[i]] < 0) { remap[ids[i]] = used.length; used.push(ids[i]); }
    indices[i] = remap[ids[i]];
  }
  const vertices = new Uint8Array(24 * used.length);
  used.forEach((v, i) => vertices.set(full.vertices.subarray(24 * v, 24 * v + 24), 24 * i));
  const narrow = used.length <= 65535, packed = narrow ? Uint16Array.from(indices) : indices;
  const mesh: ClusterMesh = { ...full, clusterLod: undefined, vertices, vertexCount: used.length,
    indexFormat: narrow ? 'uint16' : 'uint32', indices: new Uint8Array(packed.buffer, 0, packed.byteLength),
    submeshes: [{ firstIndex: 0, indexCount: indices.length, material: 0 }] };
  return { mesh, triangles: indices.length / 3, bytes: vertices.length + packed.byteLength,
    quantisation: Math.max(...[0, 1, 2].map(k => full.aabbMax[k] - full.aabbMin[k])) / 65535 };
}
