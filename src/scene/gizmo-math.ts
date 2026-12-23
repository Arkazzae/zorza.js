// The geometry of a transform gizmo (gizmo.ts): the ray under a pointer, what it meets, projection to the screen and
// the quaternion products of a rotation. Pure; results go into `out`. Quaternions are [x, y, z, w].

/** Writes the ray [origin on the near plane, unit direction] through NDC (nx, ny) of reverse-Z `invViewProj`. */
export function pointerRay(out: Float64Array, invViewProj: ArrayLike<number>, nx: number, ny: number): void {
  const m = invViewProj;
  // Depth 1 is the near plane; 0.5 lies beyond it under both projections (0 is infinity under the perspective one).
  let w = m[3] * nx + m[7] * ny + m[11] + m[15];
  for (let k = 0; k < 3; k++) out[k] = (m[k] * nx + m[4 + k] * ny + m[8 + k] + m[12 + k]) / w;
  w = m[3] * nx + m[7] * ny + m[11] * 0.5 + m[15];
  let l = 0;
  for (let k = 0; k < 3; k++) {
    const d = (m[k] * nx + m[4 + k] * ny + m[8 + k] * 0.5 + m[12 + k]) / w - out[k];
    out[3 + k] = d;
    l += d * d;
  }
  l = Math.sqrt(l) || 1;
  for (let k = 3; k < 6; k++) out[k] /= l;
}

/**
 * Writes the screen point of world (x, y, z) into out[o], out[o + 1], for a view at (view[0], view[1]) of
 * view[2] × view[3] pixels. False for a point at or behind the camera's near plane.
 */
export function projectPoint(out: Float64Array, o: number, viewProj: ArrayLike<number>, view: ArrayLike<number>, x: number, y: number, z: number): boolean {
  const m = viewProj;
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const depth = m[2] * x + m[6] * y + m[10] * z + m[14];
  if (!(w > 0) || depth > w) return false;
  out[o] = view[0] + ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w + 1) * 0.5 * view[2];
  out[o + 1] = view[1] + (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * 0.5 * view[3];
  return true;
}

/**
 * Writes into out[0] the world units covered by one screen pixel at point p in a view `height` pixels high:
 * 2 w / (proj[5] height), where w is the view depth under a perspective projection and 1 under an orthographic one.
 * 0 at or behind the near plane.
 */
export function unitsPerPixel(out: Float64Array, viewProj: ArrayLike<number>, proj: ArrayLike<number>, p: ArrayLike<number>, height: number): void {
  const m = viewProj;
  const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  const depth = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14];
  out[0] = w > 0 && depth <= w && height > 0 ? (2 * w) / (proj[5] * height) : 0;
}

/**
 * The parameter t of the point origin + t·axis (unit) closest to the line of `ray`, or NaN when the two are too close
 * to parallel to tell, or their closest points lie behind the ray's origin: a pointer past the axis's vanishing point.
 */
export function axisParameter(ray: ArrayLike<number>, origin: ArrayLike<number>, axis: ArrayLike<number>): number {
  let b = 0, ad = 0, dd = 0;
  for (let k = 0; k < 3; k++) {
    const w = origin[k] - ray[k];
    b += axis[k] * ray[3 + k];
    ad += axis[k] * w;
    dd += ray[3 + k] * w;
  }
  const denom = 1 - b * b;
  if (!(denom > 1e-4)) return Number.NaN;
  const t = (b * dd - ad) / denom;
  return dd + t * b < 0 ? Number.NaN : t;
}

/** Writes where `ray` meets the plane through `point` with unit `normal`. False when it runs along it or away. */
export function planeHit(out: Float64Array, ray: ArrayLike<number>, point: ArrayLike<number>, normal: ArrayLike<number>): boolean {
  let denom = 0, to = 0;
  for (let k = 0; k < 3; k++) {
    denom += normal[k] * ray[3 + k];
    to += normal[k] * (point[k] - ray[k]);
  }
  if (!(Math.abs(denom) > 1e-4)) return false;
  const t = to / denom;
  if (t < 0) return false;
  for (let k = 0; k < 3; k++) out[k] = ray[k] + ray[3 + k] * t;
  return true;
}

/** Distance from (px, py) to the segment (ax, ay)–(bx, by). */
export function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  const t = l > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}

/** out = a ⊗ b. `out` may be a or b. */
export function quatMultiply(out: Float64Array, a: ArrayLike<number>, b: ArrayLike<number>): void {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3], bx = b[0], by = b[1], bz = b[2], bw = b[3];
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** Writes v turned by unit quaternion q (its inverse with `inverse`) into out. `out` may be v. */
export function quatRotate(out: Float64Array, q: ArrayLike<number>, v: ArrayLike<number>, inverse = false): void {
  const s = inverse ? -1 : 1, x = q[0] * s, y = q[1] * s, z = q[2] * s, w = q[3];
  const vx = v[0], vy = v[1], vz = v[2];
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
  out[0] = vx + w * tx + y * tz - z * ty;
  out[1] = vy + w * ty + z * tx - x * tz;
  out[2] = vz + w * tz + x * ty - y * tx;
}

/** The rotation of `angle` radians about the unit `axis`. */
export function quatAxisAngle(out: Float64Array, axis: ArrayLike<number>, angle: number): void {
  const s = Math.sin(angle / 2);
  out[0] = axis[0] * s; out[1] = axis[1] * s; out[2] = axis[2] * s; out[3] = Math.cos(angle / 2);
}

/** `v` rounded to a multiple of `step`; `v` itself without one. */
export function snap(v: number, step: number): number {
  return step > 0 ? Math.round(v / step) * step : v;
}

const q1 = new Float64Array(4), q2 = new Float64Array(4);

/**
 * The local rotation of a child whose parent frame has rotation `parent` and per-axis scale `scale`, after the child is
 * turned by world rotation `turn` about its own origin: D(P⁻¹ T P) ⊗ local, where D mirrors a rotation through the
 * parent's negative axes (attachments.ts: a child's world rotation is P ⊗ D(local), and D is its own inverse).
 */
export function turnedLocal(
  out: Float64Array, local: ArrayLike<number>, parent: ArrayLike<number>, scale: ArrayLike<number>, turn: ArrayLike<number>,
): void {
  q1[0] = -parent[0]; q1[1] = -parent[1]; q1[2] = -parent[2]; q1[3] = parent[3];
  quatMultiply(q2, q1, turn);
  quatMultiply(q2, q2, parent);
  const x = scale[0] < 0 ? -1 : 1, y = scale[1] < 0 ? -1 : 1, z = scale[2] < 0 ? -1 : 1;
  q2[0] *= y * z; q2[1] *= x * z; q2[2] *= x * y;
  quatMultiply(out, q2, local);
  const n = Math.hypot(out[0], out[1], out[2], out[3]) || 1;
  for (let k = 0; k < 4; k++) out[k] /= n;
}

/**
 * The local position of a child that was at local `start` after it moved by world offset `delta`: start + P⁻¹ delta ⊘
 * scale (the parent frame's rotation and per-axis, possibly negative, scale). An axis of scale 0 keeps its number.
 */
export function movedLocal(
  out: Float64Array, start: ArrayLike<number>, parent: ArrayLike<number>, scale: ArrayLike<number>, delta: ArrayLike<number>,
): void {
  quatRotate(q1, parent, delta, true);
  for (let k = 0; k < 3; k++) out[k] = start[k] + (scale[k] !== 0 ? q1[k] / scale[k] : 0);
}
