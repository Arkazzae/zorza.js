// Measures of generated meshes for the outline, extrude and shape tests: volume, surface area, bounds, and whether a
// mesh is a closed surface wound one way (welded by position, every edge met once in each direction).

import type { Geometry } from '../../src/asset/primitives.ts';

export type V3 = [number, number, number];

export const vtx = (a: ArrayLike<number>, i: number): V3 => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);

/** The corners of triangle t (its first index / 3). */
export const corners = (g: Geometry, t: number): [V3, V3, V3] =>
  [vtx(g.positions, g.indices[t * 3]), vtx(g.positions, g.indices[t * 3 + 1]), vtx(g.positions, g.indices[t * 3 + 2])];

/** The enclosed volume: positive when every face is counter-clockwise seen from outside. */
export function volume(g: Geometry): number {
  let v = 0;
  for (let t = 0; t < g.indices.length / 3; t++) {
    const [a, b, c] = corners(g, t);
    v += dot(a, cross(b, c));
  }
  return v / 6;
}

/** The surface area of the triangles in [first, first + count) of the indices (all by default). */
export function area(g: Geometry, first = 0, count = g.indices.length): number {
  let s = 0;
  for (let t = first / 3; t < (first + count) / 3; t++) {
    const [a, b, c] = corners(g, t);
    s += len(cross(sub(b, a), sub(c, a))) / 2;
  }
  return s;
}

export function bounds(g: Geometry): { min: V3; max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < g.positions.length; i++) {
    min[i % 3] = Math.min(min[i % 3], g.positions[i]);
    max[i % 3] = Math.max(max[i % 3], g.positions[i]);
  }
  return { min, max };
}

/**
 * What keeps the mesh from being a closed surface wound one way, at most `limit` items: an edge (between welded
 * positions) met more than once in one direction, or with no reverse. Empty for a closed, consistently wound mesh.
 */
export function openEdges(g: Geometry, limit = 5): string[] {
  const id = new Map<string, number>();
  const weld = (i: number): number => {
    const key = vtx(g.positions, i).join(',');
    let k = id.get(key);
    if (k === undefined) { k = id.size; id.set(key, k); }
    return k;
  };
  const edges = new Map<string, number>();
  for (let t = 0; t < g.indices.length; t += 3) {
    const w = [weld(g.indices[t]), weld(g.indices[t + 1]), weld(g.indices[t + 2])];
    for (let k = 0; k < 3; k++) {
      const key = `${w[k]}>${w[(k + 1) % 3]}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  const problems: string[] = [];
  for (const [key, count] of edges) {
    const [a, b] = key.split('>');
    if (count !== 1) problems.push(`edge ${key} met ${count} times`);
    else if (edges.get(`${b}>${a}`) !== 1) problems.push(`edge ${key} has no reverse`);
    if (problems.length >= limit) break;
  }
  return problems;
}

/** Triangles whose winding disagrees with their vertices' normals (face normal · vertex normal ≤ 0), and normals that are not unit. */
export function normalProblems(g: Geometry, limit = 5): string[] {
  const problems: string[] = [];
  for (let i = 0; i < g.normals.length / 3 && problems.length < limit; i++) {
    const n = len(vtx(g.normals, i));
    if (Math.abs(n - 1) > 1e-6) problems.push(`normal ${i} has length ${n}`);
  }
  for (let t = 0; t < g.indices.length / 3 && problems.length < limit; t++) {
    const [a, b, c] = corners(g, t);
    const face = cross(sub(b, a), sub(c, a));
    if (len(face) < 1e-12) continue;
    for (let k = 0; k < 3; k++) {
      if (dot(face, vtx(g.normals, g.indices[t * 3 + k])) <= 0) { problems.push(`triangle ${t} winds against the normal of its vertex ${g.indices[t * 3 + k]}`); break; }
    }
  }
  return problems;
}
