// Static surfaces (heightfields and triangle meshes) for the outcome checks,
// from the scene's own geometry, the same for every engine: where a body is
// under the surface (an upward-facing triangle lies above a point on its
// vertical), and how deep a convex body reaches behind a triangle's front face.
// The heightfield's cells are planar in the scenes (heights are a sum of a
// function of x and one of z), so the diagonal an engine splits a cell along
// changes nothing.

import { penetration, type Solid } from './overlap.ts';
import type { PScene } from './scenes.ts';
import { qrot } from './geometry.ts';

/** Triangles of the scene's static surfaces in world space, binned on a square grid in x and z. */
export interface SurfaceIndex {
  /** 9 coordinates per triangle. */
  tri: Float64Array;
  /** Unit normal per triangle (front side). */
  normal: Float64Array;
  count: number;
  /** x0, z0, x1, z1 of all triangles. */
  bounds: [number, number, number, number];
  minY: number;
  cell: number;
  nx: number;
  nz: number;
  bins: number[][];
}

/** null when the scene has no heightfield or mesh body. */
export function surfaceIndex(scene: PScene, cell = 1): SurfaceIndex | null {
  const tris: number[] = [];
  for (const b of scene.bodies) {
    const s = b.shape;
    if (s.kind !== 'heightfield' && s.kind !== 'mesh') continue;
    const put = (x: number, y: number, z: number): void => {
      const w = qrot(b.q, [x, y, z]);
      tris.push(w[0] + b.p[0], w[1] + b.p[1], w[2] + b.p[2]);
    };
    if (s.kind === 'mesh') {
      for (let t = 0; t < s.indices.length; t++) { const v = 3 * s.indices[t]; put(s.vertices[v], s.vertices[v + 1], s.vertices[v + 2]); }
    } else {
      const h = (i: number, k: number): number => s.heights[k * s.cols + i];
      for (let k = 0; k < s.rows - 1; k++) for (let i = 0; i < s.cols - 1; i++) {
        const x0 = i * s.cell, x1 = x0 + s.cell, z0 = k * s.cell, z1 = z0 + s.cell;
        put(x0, h(i, k), z0); put(x0, h(i, k + 1), z1); put(x1, h(i + 1, k + 1), z1);
        put(x0, h(i, k), z0); put(x1, h(i + 1, k + 1), z1); put(x1, h(i + 1, k), z0);
      }
    }
  }
  if (!tris.length) return null;
  const count = tris.length / 9, tri = Float64Array.from(tris), normal = new Float64Array(3 * count);
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity, minY = Infinity;
  for (let t = 0; t < count; t++) {
    const o = 9 * t;
    const ux = tri[o + 3] - tri[o], uy = tri[o + 4] - tri[o + 1], uz = tri[o + 5] - tri[o + 2];
    const vx = tri[o + 6] - tri[o], vy = tri[o + 7] - tri[o + 1], vz = tri[o + 8] - tri[o + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz) || 1;
    normal[3 * t] = nx / l; normal[3 * t + 1] = ny / l; normal[3 * t + 2] = nz / l;
    for (let k = 0; k < 3; k++) {
      x0 = Math.min(x0, tri[o + 3 * k]); x1 = Math.max(x1, tri[o + 3 * k]);
      z0 = Math.min(z0, tri[o + 3 * k + 2]); z1 = Math.max(z1, tri[o + 3 * k + 2]);
      minY = Math.min(minY, tri[o + 3 * k + 1]);
    }
  }
  const nx = Math.max(1, Math.ceil((x1 - x0) / cell)), nz = Math.max(1, Math.ceil((z1 - z0) / cell));
  const bins: number[][] = Array.from({ length: nx * nz }, () => []);
  const index: SurfaceIndex = { tri, normal, count, bounds: [x0, z0, x1, z1], minY, cell, nx, nz, bins };
  for (let t = 0; t < count; t++) {
    const o = 9 * t;
    const a = Math.min(tri[o], tri[o + 3], tri[o + 6]), b = Math.max(tri[o], tri[o + 3], tri[o + 6]);
    const c = Math.min(tri[o + 2], tri[o + 5], tri[o + 8]), d = Math.max(tri[o + 2], tri[o + 5], tri[o + 8]);
    forCells(index, a, c, b, d, bin => bin.push(t));
  }
  return index;
}

function forCells(s: SurfaceIndex, x0: number, z0: number, x1: number, z1: number, f: (bin: number[]) => void): void {
  if (x0 > s.bounds[2] || x1 < s.bounds[0] || z0 > s.bounds[3] || z1 < s.bounds[1]) return;
  const i0 = Math.min(s.nx - 1, Math.max(0, Math.floor((x0 - s.bounds[0]) / s.cell))), i1 = Math.min(s.nx - 1, Math.floor((x1 - s.bounds[0]) / s.cell));
  const k0 = Math.min(s.nz - 1, Math.max(0, Math.floor((z0 - s.bounds[1]) / s.cell))), k1 = Math.min(s.nz - 1, Math.floor((z1 - s.bounds[1]) / s.cell));
  for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) f(s.bins[k * s.nx + i]);
}

/** Barycentric test of (x, z) against triangle t projected on the ground plane; returns the triangle's height there or NaN. */
function heightIn(s: SurfaceIndex, t: number, x: number, z: number): number {
  const T = s.tri, o = 9 * t;
  const ax = T[o], az = T[o + 2], bx = T[o + 3], bz = T[o + 5], cx = T[o + 6], cz = T[o + 8];
  const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
  if (Math.abs(d) < 1e-14) return NaN;
  const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
  const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
  const l3 = 1 - l1 - l2;
  if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) return NaN;
  return l1 * T[o + 1] + l2 * T[o + 4] + l3 * T[o + 7];
}

/** Whether an upward-facing surface triangle lies above (x, y, z) on its vertical. */
export function underSurface(s: SurfaceIndex, x: number, y: number, z: number): boolean {
  let under = false;
  forCells(s, x, z, x, z, bin => {
    for (const t of bin) {
      if (under || s.normal[3 * t + 1] <= 0.05) continue;
      const h = heightIn(s, t, x, z);
      if (h > y) under = true;
    }
  });
  return under;
}

export function insideBounds(s: SurfaceIndex, x: number, z: number): boolean {
  return x >= s.bounds[0] && x <= s.bounds[2] && z >= s.bounds[1] && z <= s.bounds[3];
}

/** Triangle t as a convex solid (its three corners), for the support-function depth of overlap.ts. */
function triangleSolid(s: SurfaceIndex, t: number): Solid {
  const T = s.tri, o = 9 * t, N = s.normal;
  const c = new Float64Array([(T[o] + T[o + 3] + T[o + 6]) / 3, (T[o + 1] + T[o + 4] + T[o + 7]) / 3, (T[o + 2] + T[o + 5] + T[o + 8]) / 3]);
  const ex = T[o + 3] - T[o], ey = T[o + 4] - T[o + 1], ez = T[o + 5] - T[o + 2], el = Math.hypot(ex, ey, ez) || 1;
  const nx = N[3 * t], ny = N[3 * t + 1], nz = N[3 * t + 2];
  const ux = ex / el, uy = ey / el, uz = ez / el;
  const axes = new Float64Array([ux, uy, uz, nx, ny, nz, uy * nz - uz * ny, uz * nx - ux * nz, ux * ny - uy * nx]);
  let bound = 0;
  for (let k = 0; k < 3; k++) bound = Math.max(bound, Math.hypot(T[o + 3 * k] - c[0], T[o + 3 * k + 1] - c[1], T[o + 3 * k + 2] - c[2]));
  return { kind: 'hull', c, axes, e: new Float64Array(0), bound, pts: T.slice(o, o + 9) };
}

/**
 * Deepest overlap of a convex solid (or a compound's children) with any single surface triangle:
 * the support-function depth of overlap.ts against the triangle as a convex set, so a body resting
 * across an edge or a step is measured by the smallest translation that frees it from each triangle.
 */
export function surfaceDepth(s: SurfaceIndex, solid: Solid): number {
  let best = 0;
  const r = solid.bound, c = solid.c, T = s.tri, N = s.normal;
  const seen = new Set<number>();
  forCells(s, c[0] - r, c[2] - r, c[0] + r, c[2] + r, bin => {
    for (const t of bin) {
      if (seen.has(t)) continue;
      seen.add(t);
      const o = 9 * t;
      const plane = N[3 * t] * (c[0] - T[o]) + N[3 * t + 1] * (c[1] - T[o + 1]) + N[3 * t + 2] * (c[2] - T[o + 2]);
      if (Math.abs(plane) > r) continue;
      const d = penetration(solid, triangleSolid(s, t)).depth;
      if (d > best) best = d;
    }
  });
  return best;
}
