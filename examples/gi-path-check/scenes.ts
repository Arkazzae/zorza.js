// Small scenes with known answers for the path tracer check.

import type { DiffuseGiMesh } from '../../src/gi/index.ts';

export type Vec3 = [number, number, number];

/** The rectangle corner, corner + u, corner + u + v, corner + v, front facing u × v. */
export function rectangle(corner: Vec3, u: Vec3, v: Vec3): { positions: number[]; indices: number[] } {
  const positions: number[] = [];
  for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
    for (let k = 0; k < 3; k++) positions.push(corner[k] + a * u[k] + b * v[k]);
  }
  return { positions, indices: [0, 1, 2, 0, 2, 3] };
}

/** The six faces of the box from `lo` to `hi`, front facing inward, one single-sided mesh. */
export function room(lo: Vec3, hi: Vec3, albedo: Vec3, emission: Vec3 = [0, 0, 0]): DiffuseGiMesh {
  const size = hi.map((h, k) => h - lo[k]) as Vec3;
  const positions: number[] = [], indices: number[] = [];
  for (let axis = 0; axis < 3; axis++) {
    const a = (axis + 1) % 3, b = (axis + 2) % 3;
    for (let side = 0; side < 2; side++) {
      const corner = [...lo] as Vec3, u: Vec3 = [0, 0, 0], v: Vec3 = [0, 0, 0];
      corner[axis] = side ? hi[axis] : lo[axis];
      // u × v points along +axis on the low side and −axis on the high side.
      u[side ? b : a] = size[side ? b : a];
      v[side ? a : b] = size[side ? a : b];
      const face = rectangle(corner, u, v), base = positions.length / 3;
      positions.push(...face.positions);
      indices.push(...face.indices.map(i => i + base));
    }
  }
  return { positions, indices, albedo, emission };
}

/** A latitude-longitude sphere about the origin, front facing inward. */
export function innerSphere(radius: number, rings: number, albedo: Vec3, emission: Vec3): DiffuseGiMesh {
  const segments = rings * 2, positions: number[] = [], indices: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const theta = Math.PI * r / rings;
    for (let s = 0; s < segments; s++) {
      const phi = 2 * Math.PI * s / segments;
      positions.push(radius * Math.sin(theta) * Math.cos(phi), radius * Math.cos(theta), radius * Math.sin(theta) * Math.sin(phi));
    }
  }
  const at = (r: number, s: number): number => r * segments + s % segments;
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segments; s++) {
      if (r > 0) indices.push(at(r, s), at(r + 1, s), at(r, s + 1));
      if (r < rings - 1) indices.push(at(r, s + 1), at(r + 1, s), at(r + 1, s + 1));
    }
  }
  return { positions, indices, albedo, emission };
}

/** A closed box of 12 outward triangles. */
export function solid(lo: Vec3, hi: Vec3, albedo: Vec3, emission: Vec3 = [0, 0, 0]): DiffuseGiMesh {
  const inward = room(lo, hi, albedo, emission);
  const indices = [...inward.indices as number[]];
  for (let i = 0; i < indices.length; i += 3) [indices[i + 1], indices[i + 2]] = [indices[i + 2], indices[i + 1]];
  return { ...inward, indices };
}
