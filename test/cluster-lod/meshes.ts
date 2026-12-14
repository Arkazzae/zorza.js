// Seeded meshes with smooth normals and UV charts for the simplifier tests. Each one stresses a different part of the
// simplifier: the ridge has steep slopes, an open border and a UV seam between two charts; the sphere is closed and
// curved everywhere; the torus is closed with two UV seams that cross; the tube has a UV seam that ends on two open
// borders.
import { elevation, ridge } from '../../examples/terrain-check/ridge.ts';

export interface TestMesh {
  readonly name: string;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
}

/** mulberry32: a small seeded generator. */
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

/** Smooth seeded bumps: a sum of random plane waves, about −0.5 to 0.5. */
function bumps(random: () => number, waves: number, frequency: number): (x: number, y: number, z: number) => number {
  const terms = Array.from({ length: waves }, () => {
    const f = frequency * (0.5 + random()), a = 2 * Math.PI * random(), b = Math.acos(2 * random() - 1);
    return [f * Math.sin(b) * Math.cos(a), f * Math.sin(b) * Math.sin(a), f * Math.cos(b), 2 * Math.PI * random(), 0.5 + random()];
  });
  return (x, y, z) => terms.reduce((sum, [fx, fy, fz, phase, weight]) => sum + weight * Math.sin(fx * x + fy * y + fz * z + phase), 0) / waves;
}

/** Area-weighted normals summed per position, so that both sides of a UV seam get the same normal. */
function smoothNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  const key = (v: number) => `${positions[3 * v]},${positions[3 * v + 1]},${positions[3 * v + 2]}`;
  const sums = new Map<string, [number, number, number]>();
  for (let t = 0; t < indices.length; t += 3) {
    const a = 3 * indices[t], b = 3 * indices[t + 1], c = 3 * indices[t + 2];
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    for (let k = 0; k < 3; k++) {
      const v = indices[t + k], at = key(v);
      let sum = sums.get(at);
      if (!sum) sums.set(at, sum = [0, 0, 0]);
      sum[0] += n[0]; sum[1] += n[1]; sum[2] += n[2];
    }
  }
  for (let v = 0; v < positions.length / 3; v++) {
    const sum = sums.get(key(v));
    if (!sum) continue;
    const length = Math.hypot(sum[0], sum[1], sum[2]) || 1;
    normals[3 * v] = sum[0] / length; normals[3 * v + 1] = sum[1] / length; normals[3 * v + 2] = sum[2] / length;
  }
  return normals;
}

/** 96 × 96 quads of terrain with an open border and two UV charts meeting along x = 0, 18,432 triangles. */
export function ridgeMesh(): TestMesh {
  const source = ridge(elevation());
  return { name: 'ridge', positions: source.positions, normals: source.normals, uvs: source.uvs, indices: source.indices };
}

/** A closed bumpy icosphere of 20 · 4^subdivisions triangles, without UVs. */
export function sphereMesh(subdivisions: number, seed: number): TestMesh {
  const random = seeded(seed), height = bumps(random, 6, 3), g = (1 + Math.sqrt(5)) / 2;
  const points = [-1, g, 0, 1, g, 0, -1, -g, 0, 1, -g, 0, 0, -1, g, 0, 1, g, 0, -1, -g, 0, 1, -g, g, 0, -1, g, 0, 1, -g, 0, -1, -g, 0, 1];
  let triangles = [0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
    3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1];
  for (let level = 0; level < subdivisions; level++) {
    const middle = new Map<number, number>(), next: number[] = [];
    const mid = (a: number, b: number) => {
      const key = Math.min(a, b) * 1e7 + Math.max(a, b);
      let m = middle.get(key);
      if (m === undefined) {
        m = points.length / 3;
        for (let k = 0; k < 3; k++) points.push((points[3 * a + k] + points[3 * b + k]) / 2);
        middle.set(key, m);
      }
      return m;
    };
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = [triangles[t], triangles[t + 1], triangles[t + 2]], ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      next.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    triangles = next;
  }
  const positions = new Float32Array(points.length);
  for (let v = 0; v < points.length / 3; v++) {
    const x = points[3 * v], y = points[3 * v + 1], z = points[3 * v + 2], l = Math.hypot(x, y, z);
    const r = 1 + 0.08 * height(x / l, y / l, z / l);
    positions.set([r * x / l, r * y / l, r * z / l], 3 * v);
  }
  const indices = Uint32Array.from(triangles);
  return { name: 'sphere', positions, normals: smoothNormals(positions, indices), uvs: new Float32Array(2 * points.length / 3), indices };
}

/** A grid of (columns + 1) × (rows + 1) vertices with UVs over [0, 1]², two triangles per cell. */
function grid(columns: number, rows: number, at: (u: number, v: number) => [number, number, number]): { positions: Float32Array; uvs: Float32Array; indices: Uint32Array } {
  const positions = new Float32Array(3 * (columns + 1) * (rows + 1)), uvs = new Float32Array(2 * (columns + 1) * (rows + 1)), indices: number[] = [];
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= columns; i++) {
      const v = j * (columns + 1) + i;
      positions.set(at(i / columns, j / rows), 3 * v);
      uvs[2 * v] = i / columns; uvs[2 * v + 1] = j / rows;
      if (i && j) indices.push(v - columns - 2, v - 1, v, v - columns - 2, v, v - columns - 1);
    }
  }
  return { positions, uvs, indices: Uint32Array.from(indices) };
}

/**
 * A closed bumpy torus of 2 · around · across triangles. The UV chart wraps both ways, so its seams cross at one
 * position. The last row and column repeat the first ones' positions exactly.
 */
export function torusMesh(around: number, across: number, seed: number): TestMesh {
  const height = bumps(seeded(seed), 8, 5);
  const ring = (t: number) => t === 1 ? 0 : 2 * Math.PI * t;
  const { positions, uvs, indices } = grid(around, across, (u, v) => {
    const theta = ring(u), phi = ring(v), cx = Math.cos(theta), sz = Math.sin(theta), cp = Math.cos(phi), sp = Math.sin(phi);
    const r = 0.35 * (1 + 0.15 * height(cx * cp, sp, sz * cp));
    return [(1 + r * cp) * cx, r * sp, (1 + r * cp) * sz];
  });
  return { name: 'torus', positions, normals: smoothNormals(positions, indices), uvs, indices };
}

/** An open bumpy tube of 2 · around · along triangles, its UV seam running from one open end to the other. */
export function tubeMesh(around: number, along: number, seed: number): TestMesh {
  const height = bumps(seeded(seed), 6, 4);
  const { positions, uvs, indices } = grid(around, along, (u, v) => {
    const theta = u === 1 ? 0 : 2 * Math.PI * u, c = Math.cos(theta), s = Math.sin(theta), y = 3 * v - 1.5;
    const r = 0.5 * (1 + 0.2 * height(c, y / 3, s));
    return [r * c, y, -r * s];
  });
  return { name: 'tube', positions, normals: smoothNormals(positions, indices), uvs, indices };
}
