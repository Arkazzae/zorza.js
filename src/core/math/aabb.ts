// Axis-aligned boxes as Float32Array(6): [minX, minY, minZ, maxX, maxY, maxZ].

export type Aabb = Float32Array;

export function create(): Aabb {
  return empty(new Float32Array(6));
}

/** Inverted box that any point expands. */
export function empty(out: Aabb): Aabb {
  out[0] = out[1] = out[2] = Infinity;
  out[3] = out[4] = out[5] = -Infinity;
  return out;
}

export function isEmpty(a: ArrayLike<number>): boolean {
  return a[0] > a[3] || a[1] > a[4] || a[2] > a[5];
}

export function set(out: Aabb, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): Aabb {
  out[0] = minX; out[1] = minY; out[2] = minZ; out[3] = maxX; out[4] = maxY; out[5] = maxZ;
  return out;
}

export function expandPoint(out: Aabb, x: number, y: number, z: number): Aabb {
  if (x < out[0]) out[0] = x; if (x > out[3]) out[3] = x;
  if (y < out[1]) out[1] = y; if (y > out[4]) out[4] = y;
  if (z < out[2]) out[2] = z; if (z > out[5]) out[5] = z;
  return out;
}

export function union(out: Aabb, a: ArrayLike<number>, b: ArrayLike<number>): Aabb {
  out[0] = Math.min(a[0], b[0]); out[1] = Math.min(a[1], b[1]); out[2] = Math.min(a[2], b[2]);
  out[3] = Math.max(a[3], b[3]); out[4] = Math.max(a[4], b[4]); out[5] = Math.max(a[5], b[5]);
  return out;
}

export function center(out: Float32Array, a: ArrayLike<number>): Float32Array {
  out[0] = (a[0] + a[3]) * 0.5; out[1] = (a[1] + a[4]) * 0.5; out[2] = (a[2] + a[5]) * 0.5;
  return out;
}

/** Half sizes. */
export function extents(out: Float32Array, a: ArrayLike<number>): Float32Array {
  out[0] = (a[3] - a[0]) * 0.5; out[1] = (a[4] - a[1]) * 0.5; out[2] = (a[5] - a[2]) * 0.5;
  return out;
}

/** Radius of the sphere through the box corners, centred on the box. */
export function boundingRadius(a: ArrayLike<number>): number {
  const x = a[3] - a[0], y = a[4] - a[1], z = a[5] - a[2];
  return 0.5 * Math.sqrt(x * x + y * y + z * z);
}

/** Box of `a` transformed by a 3×4 affine matrix (rows), via the absolute-value trick. */
export function transformMat34(out: Aabb, a: ArrayLike<number>, m: ArrayLike<number>): Aabb {
  const cx = (a[0] + a[3]) * 0.5, cy = (a[1] + a[4]) * 0.5, cz = (a[2] + a[5]) * 0.5;
  const ex = (a[3] - a[0]) * 0.5, ey = (a[4] - a[1]) * 0.5, ez = (a[5] - a[2]) * 0.5;
  for (let r = 0; r < 3; r++) {
    const m0 = m[r * 4], m1 = m[r * 4 + 1], m2 = m[r * 4 + 2];
    const c = m0 * cx + m1 * cy + m2 * cz + m[r * 4 + 3];
    const e = Math.abs(m0) * ex + Math.abs(m1) * ey + Math.abs(m2) * ez;
    out[r] = c - e;
    out[r + 3] = c + e;
  }
  return out;
}

export function containsPoint(a: ArrayLike<number>, x: number, y: number, z: number): boolean {
  return x >= a[0] && x <= a[3] && y >= a[1] && y <= a[4] && z >= a[2] && z <= a[5];
}

export function intersects(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  return a[0] <= b[3] && a[3] >= b[0] && a[1] <= b[4] && a[4] >= b[1] && a[2] <= b[5] && a[5] >= b[2];
}
