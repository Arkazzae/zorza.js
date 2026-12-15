// Procedural meshes for the simplifier quality comparison. Nothing is downloaded. The sphere and torus follow
// the recipes of test/cluster-lod/dag.test.ts; their normals here are area-weighted face normals, so normal
// deviation measures the shape and not a radial approximation of it.
import { elevation, ridge } from '../../../examples/terrain-check/ridge.ts';
import type { ClusterLodMesh } from '../types.ts';

export interface QualityFixture {
  readonly name: string;
  readonly description: string;
  readonly mesh: ClusterLodMesh;
  /** False when the UVs are constant placeholders; UV deviation is then not reported. */
  readonly hasUvs: boolean;
}

/** mulberry32, as in the DAG tests. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** Smooth seeded bumps: a sum of random plane waves. */
function bumps(random: () => number, waves: number, frequency: number): (x: number, y: number, z: number) => number {
  const terms = Array.from({ length: waves }, () => {
    const f = frequency * (0.5 + random()), a = 2 * Math.PI * random(), b = Math.acos(2 * random() - 1);
    return [f * Math.sin(b) * Math.cos(a), f * Math.sin(b) * Math.sin(a), f * Math.cos(b), 2 * Math.PI * random(), 0.5 + random()];
  });
  return (x, y, z) => terms.reduce((sum, [fx, fy, fz, phase, weight]) => sum + weight * Math.sin(fx * x + fy * y + fz * z + phase), 0) / waves;
}

/**
 * Area-weighted face normals summed per position, so vertices split for a UV seam get one shared normal and
 * shading stays continuous across the seam, as an authored mesh would have it.
 */
export function smoothNormals(positions: ArrayLike<number>, indices: ArrayLike<number>): Float32Array {
  const vertices = positions.length / 3, key = new Map<string, number>(), owner = new Int32Array(vertices);
  for (let v = 0; v < vertices; v++) {
    const k = `${positions[3 * v]},${positions[3 * v + 1]},${positions[3 * v + 2]}`;
    let o = key.get(k);
    if (o === undefined) key.set(k, o = v);
    owner[v] = o;
  }
  const sum = new Float64Array(3 * vertices);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    const abx = positions[3 * b] - positions[3 * a], aby = positions[3 * b + 1] - positions[3 * a + 1], abz = positions[3 * b + 2] - positions[3 * a + 2];
    const acx = positions[3 * c] - positions[3 * a], acy = positions[3 * c + 1] - positions[3 * a + 1], acz = positions[3 * c + 2] - positions[3 * a + 2];
    const n = [aby * acz - abz * acy, abz * acx - abx * acz, abx * acy - aby * acx];
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) sum[3 * owner[v] + k] += n[k];
  }
  const normals = new Float32Array(3 * vertices);
  for (let v = 0; v < vertices; v++) {
    const o = owner[v], l = Math.hypot(sum[3 * o], sum[3 * o + 1], sum[3 * o + 2]) || 1;
    for (let k = 0; k < 3; k++) normals[3 * v + k] = sum[3 * o + k] / l;
  }
  return normals;
}

function finish(positions: number[], triangles: number[], uvs: number[] | null): ClusterLodMesh {
  const p = Float32Array.from(positions), indices = Uint32Array.from(triangles);
  return { positions: p, normals: smoothNormals(p, indices), uvs: uvs ? Float32Array.from(uvs) : new Float32Array(2 * p.length / 3), indices, material: 0 };
}

/** A closed, welded, bumpy icosphere: 20 · 4^subdivisions triangles. */
export function sphereMesh(subdivisions: number, seed: number, amplitude = 0.08): ClusterLodMesh {
  const random = seeded(seed), g = (1 + Math.sqrt(5)) / 2;
  const positions = [-1, g, 0, 1, g, 0, -1, -g, 0, 1, -g, 0, 0, -1, g, 0, 1, g, 0, -1, -g, 0, 1, -g, g, 0, -1, g, 0, 1, -g, 0, -1, -g, 0, 1];
  let triangles = [0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
    3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1];
  for (let level = 0; level < subdivisions; level++) {
    const middle = new Map<number, number>(), next: number[] = [];
    const mid = (a: number, b: number) => {
      const key = Math.min(a, b) * 1e7 + Math.max(a, b);
      let m = middle.get(key);
      if (m === undefined) {
        m = positions.length / 3;
        for (let k = 0; k < 3; k++) positions.push((positions[3 * a + k] + positions[3 * b + k]) / 2);
        middle.set(key, m);
      }
      return m;
    };
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = triangles.slice(t, t + 3), ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      next.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    triangles = next;
  }
  const height = bumps(random, 8, 6);
  for (let v = 0; v < positions.length; v += 3) {
    const l = Math.hypot(positions[v], positions[v + 1], positions[v + 2]);
    const x = positions[v] / l, y = positions[v + 1] / l, z = positions[v + 2] / l, r = 1 + amplitude * height(x, y, z);
    positions[v] = x * r; positions[v + 1] = y * r; positions[v + 2] = z * r;
  }
  return finish(positions, triangles, null);
}

/** A closed, welded, bumpy torus grid: 2 · around · across triangles. */
export function torusMesh(around: number, across: number, seed: number): ClusterLodMesh {
  const random = seeded(seed), height = bumps(random, 8, 5), positions: number[] = [], triangles: number[] = [];
  for (let i = 0; i < around; i++) {
    for (let j = 0; j < across; j++) {
      const theta = 2 * Math.PI * i / around, phi = 2 * Math.PI * j / across;
      const cx = Math.cos(theta), sz = Math.sin(theta), cp = Math.cos(phi), sp = Math.sin(phi);
      const r = 0.35 * (1 + 0.15 * height(cx * cp, sp, sz * cp));
      positions.push((1 + r * cp) * cx, r * sp, (1 + r * cp) * sz);
      const a = i * across + j, b = ((i + 1) % around) * across + j;
      const c = ((i + 1) % around) * across + (j + 1) % across, d = i * across + (j + 1) % across;
      triangles.push(a, d, c, a, c, b);
    }
  }
  return finish(positions, triangles, null);
}

/**
 * An open, bumpy tube: 2 · around · along triangles, open at both ends. One column of vertices is duplicated
 * so u runs from 0 to 1 around it: a UV seam along its length that meets both open borders.
 */
export function tubeMesh(around: number, along: number, seed: number): ClusterLodMesh {
  const random = seeded(seed), height = bumps(random, 8, 4), positions: number[] = [], uvs: number[] = [], triangles: number[] = [];
  const row = around + 1;
  for (let j = 0; j <= along; j++) {
    for (let i = 0; i <= around; i++) {
      const theta = 2 * Math.PI * (i % around) / around, y = 2 * j / along - 1;
      const c = Math.cos(theta), s = Math.sin(theta), r = 0.5 * (1 + 0.2 * height(c, y, s));
      positions.push(r * c, y, r * s);
      uvs.push(i / around, j / along);
      if (i < around && j < along) {
        const a = j * row + i, b = a + 1, d = a + row, e = d + 1;
        triangles.push(a, d, e, a, e, b);
      }
    }
  }
  return finish(positions, triangles, uvs);
}

/** The terrain of examples/terrain-check: two UV charts that share a position edge, and open borders. */
export function ridgeMesh(): ClusterLodMesh {
  const src = ridge(elevation());
  return { positions: src.positions, normals: src.normals, uvs: src.uvs, indices: src.indices, material: 0 };
}

export function qualityFixtures(): QualityFixture[] {
  return [
    { name: 'ridge', description: 'terrain 97 × 97 samples, two UV charts split along x = 0, open borders', mesh: ridgeMesh(), hasUvs: true },
    { name: 'sphere', description: 'closed bumpy icosphere, welded, no UVs', mesh: sphereMesh(5, 0x51ab), hasUvs: false },
    { name: 'torus', description: 'closed bumpy torus 100 × 100, welded, no UVs', mesh: torusMesh(100, 100, 0x7041), hasUvs: false },
    { name: 'tube', description: 'open bumpy tube 96 × 96, UV seam along its length meeting both open ends', mesh: tubeMesh(96, 96, 0x7b0e), hasUvs: true },
  ];
}
