// The rule that bakes a linear map into a vertex's tangent frame, shared by the glTF packer (tools/pack/primitives.ts,
// node transforms) and the static merge (src/render/static-merge.ts, placements with a per-axis scale), so the two
// never differ: the normal through the inverse transpose, normalised; the tangent through the map, normalised; the
// bitangent sign recomputed from the transformed bitangent, so a mirror flips it. A map with a negative determinant
// also reverses the winding, which the caller flips in the indices. Pure, double precision.

/**
 * Bakes the 3×3 linear map `m` and its normal matrix `nm` (the inverse transpose), both column-major, into the normal
 * (nx, ny, nz) and, with `tangent`, the tangent (tx, ty, tz) whose bitangent is sign(w) · cross(n, t): writes the unit
 * normal to out[0..3) and, with `tangent`, the unit tangent to out[3..6) and the new sign (±1) to out[6].
 */
export function bakeFrame(
  m: ArrayLike<number>, nm: ArrayLike<number>, nx: number, ny: number, nz: number,
  tx: number, ty: number, tz: number, w: number, tangent: boolean, out: number[],
): void {
  let ax = nm[0] * nx + nm[3] * ny + nm[6] * nz;
  let ay = nm[1] * nx + nm[4] * ny + nm[7] * nz;
  let az = nm[2] * nx + nm[5] * ny + nm[8] * nz;
  const ln = Math.hypot(ax, ay, az);
  if (ln > 0) { ax /= ln; ay /= ln; az /= ln; }
  out[0] = ax; out[1] = ay; out[2] = az;
  if (!tangent) return;
  const sign = w < 0 ? -1 : 1;
  // The original bitangent, sign · cross(n, t), through the map like any vector.
  const bx = sign * (ny * tz - nz * ty), by = sign * (nz * tx - nx * tz), bz = sign * (nx * ty - ny * tx);
  let cx = m[0] * tx + m[3] * ty + m[6] * tz;
  let cy = m[1] * tx + m[4] * ty + m[7] * tz;
  let cz = m[2] * tx + m[5] * ty + m[8] * tz;
  const mbx = m[0] * bx + m[3] * by + m[6] * bz;
  const mby = m[1] * bx + m[4] * by + m[7] * bz;
  const mbz = m[2] * bx + m[5] * by + m[8] * bz;
  const lt = Math.hypot(cx, cy, cz);
  if (lt > 0) { cx /= lt; cy /= lt; cz /= lt; }
  const kx = ay * cz - az * cy, ky = az * cx - ax * cz, kz = ax * cy - ay * cx;
  out[3] = cx; out[4] = cy; out[5] = cz;
  out[6] = kx * mbx + ky * mby + kz * mbz < 0 ? -1 : 1;
}

/**
 * The linear part of translation · rotation (unit quaternion) · per-axis scale and its normal matrix, column-major, into
 * m and nm (9 numbers each); returns the determinant's sign (−1 when an odd number of scales is negative). The normal
 * matrix of R · S is R · S⁻¹, so scales must not be 0.
 */
export function linearTRS(qx: number, qy: number, qz: number, qw: number, sx: number, sy: number, sz: number, m: number[], nm: number[]): number {
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  // Rotation columns.
  const r0 = 1 - (yy + zz), r1 = xy + wz, r2 = xz - wy;
  const r3 = xy - wz, r4 = 1 - (xx + zz), r5 = yz + wx;
  const r6 = xz + wy, r7 = yz - wx, r8 = 1 - (xx + yy);
  m[0] = r0 * sx; m[1] = r1 * sx; m[2] = r2 * sx;
  m[3] = r3 * sy; m[4] = r4 * sy; m[5] = r5 * sy;
  m[6] = r6 * sz; m[7] = r7 * sz; m[8] = r8 * sz;
  const ix = 1 / sx, iy = 1 / sy, iz = 1 / sz;
  nm[0] = r0 * ix; nm[1] = r1 * ix; nm[2] = r2 * ix;
  nm[3] = r3 * iy; nm[4] = r4 * iy; nm[5] = r5 * iy;
  nm[6] = r6 * iz; nm[7] = r7 * iz; nm[8] = r8 * iz;
  return (sx < 0 ? 1 : 0) ^ (sy < 0 ? 1 : 0) ^ (sz < 0 ? 1 : 0) ? -1 : 1;
}
