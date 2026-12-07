// Rays as Float32Array(6): [originX, originY, originZ, dirX, dirY, dirZ].
// Intersection functions return the hit distance t (in units of |dir|) or −1.

export type Ray = Float32Array;

export function create(): Ray {
  const out = new Float32Array(6);
  out[5] = -1;
  return out;
}

export function set(out: Ray, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): Ray {
  out[0] = ox; out[1] = oy; out[2] = oz; out[3] = dx; out[4] = dy; out[5] = dz;
  return out;
}

/**
 * Ray through a point in NDC (x, y in [−1, 1], +y up) from an inverse
 * view-projection matrix built with mat4.perspectiveReverseZ or
 * mat4.orthographicReverseZ. Unprojects the near plane (depth 1) and a far
 * point (depth 0.5) so the infinite far plane never produces a division by
 * zero. The origin is on the near plane and the direction is normalised; under
 * the orthographic projection every ray has the camera's forward direction.
 */
export function fromNdc(out: Ray, invViewProj: ArrayLike<number>, x: number, y: number): Ray {
  const m = invViewProj;
  let w = m[3] * x + m[7] * y + m[11] * 1 + m[15];
  const nx = (m[0] * x + m[4] * y + m[8] + m[12]) / w;
  const ny = (m[1] * x + m[5] * y + m[9] + m[13]) / w;
  const nz = (m[2] * x + m[6] * y + m[10] + m[14]) / w;
  w = m[3] * x + m[7] * y + m[11] * 0.5 + m[15];
  const fx = (m[0] * x + m[4] * y + m[8] * 0.5 + m[12]) / w;
  const fy = (m[1] * x + m[5] * y + m[9] * 0.5 + m[13]) / w;
  const fz = (m[2] * x + m[6] * y + m[10] * 0.5 + m[14]) / w;
  const dx = fx - nx, dy = fy - ny, dz = fz - nz;
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  out[0] = nx; out[1] = ny; out[2] = nz;
  out[3] = dx / l; out[4] = dy / l; out[5] = dz / l;
  return out;
}

/** Slab test. Returns the entry distance (0 when the origin is inside), or −1. */
export function intersectAabb(r: ArrayLike<number>, box: ArrayLike<number>): number {
  let tmin = 0, tmax = Infinity;
  for (let i = 0; i < 3; i++) {
    const o = r[i], d = r[i + 3], lo = box[i], hi = box[i + 3];
    if (d === 0) {
      if (o < lo || o > hi) return -1;
      continue;
    }
    const inv = 1 / d;
    let t0 = (lo - o) * inv, t1 = (hi - o) * inv;
    if (t0 > t1) { const t = t0; t0 = t1; t1 = t; }
    if (t0 > tmin) tmin = t0;
    if (t1 < tmax) tmax = t1;
    if (tmin > tmax) return -1;
  }
  return tmin;
}

/** Nearest non-negative hit with a sphere, or −1. */
export function intersectSphere(r: ArrayLike<number>, cx: number, cy: number, cz: number, radius: number): number {
  const ox = r[0] - cx, oy = r[1] - cy, oz = r[2] - cz;
  const dx = r[3], dy = r[4], dz = r[5];
  const a = dx * dx + dy * dy + dz * dz;
  const b = ox * dx + oy * dy + oz * dz;
  const c = ox * ox + oy * oy + oz * oz - radius * radius;
  const disc = b * b - a * c;
  if (disc < 0 || a === 0) return -1;
  const s = Math.sqrt(disc);
  let t = (-b - s) / a;
  if (t < 0) t = (-b + s) / a;
  return t < 0 ? -1 : t;
}

/** Plane n·p + d = 0. Returns t ≥ 0 or −1 (parallel or behind). */
export function intersectPlane(r: ArrayLike<number>, nx: number, ny: number, nz: number, d: number): number {
  const denom = nx * r[3] + ny * r[4] + nz * r[5];
  if (denom === 0) return -1;
  const t = -(nx * r[0] + ny * r[1] + nz * r[2] + d) / denom;
  return t < 0 ? -1 : t;
}

export function at(out: Float32Array, r: ArrayLike<number>, t: number): Float32Array {
  out[0] = r[0] + r[3] * t; out[1] = r[1] + r[4] * t; out[2] = r[2] + r[5] * t;
  return out;
}
