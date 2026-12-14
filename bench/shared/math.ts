// Allocation-free helpers adapters share, so every engine converts the
// neutral data with the same arithmetic.

/**
 * TRS (8 floats: px py pz scale qx qy qz qw at src[s]) → column-major mat4 at
 * out[o]. The memory layout three.js, Babylon.js and PlayCanvas all use.
 */
export function trsToMat4(src: Float32Array, s: number, out: Float32Array, o: number): void {
  const px = src[s], py = src[s + 1], pz = src[s + 2], sc = src[s + 3];
  const x = src[s + 4], y = src[s + 5], z = src[s + 6], w = src[s + 7];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  out[o] = (1 - (yy + zz)) * sc; out[o + 1] = (xy + wz) * sc; out[o + 2] = (xz - wy) * sc; out[o + 3] = 0;
  out[o + 4] = (xy - wz) * sc; out[o + 5] = (1 - (xx + zz)) * sc; out[o + 6] = (yz + wx) * sc; out[o + 7] = 0;
  out[o + 8] = (xz + wy) * sc; out[o + 9] = (yz - wx) * sc; out[o + 10] = (1 - (xx + yy)) * sc; out[o + 11] = 0;
  out[o + 12] = px; out[o + 13] = py; out[o + 14] = pz; out[o + 15] = 1;
}

/**
 * trsToMat4's arithmetic, with the four columns `stride` floats apart: column k at
 * out[o + k·stride .. +3]. For vertex formats that keep each column in its own block.
 */
export function trsToMat4Columns(src: Float32Array, s: number, out: Float32Array, o: number, stride: number): void {
  const px = src[s], py = src[s + 1], pz = src[s + 2], sc = src[s + 3];
  const x = src[s + 4], y = src[s + 5], z = src[s + 6], w = src[s + 7];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const o1 = o + stride, o2 = o1 + stride, o3 = o2 + stride;
  out[o] = (1 - (yy + zz)) * sc; out[o + 1] = (xy + wz) * sc; out[o + 2] = (xz - wy) * sc; out[o + 3] = 0;
  out[o1] = (xy - wz) * sc; out[o1 + 1] = (1 - (xx + zz)) * sc; out[o1 + 2] = (yz + wx) * sc; out[o1 + 3] = 0;
  out[o2] = (xz + wy) * sc; out[o2 + 1] = (yz - wx) * sc; out[o2 + 2] = (1 - (xx + yy)) * sc; out[o2 + 3] = 0;
  out[o3] = px; out[o3 + 1] = py; out[o3 + 2] = pz; out[o3 + 3] = 1;
}

/** Rotates (x, y, z) by unit quaternion q at q[o]; writes out[0..2]. */
export function rotate(q: ArrayLike<number>, o: number, x: number, y: number, z: number, out: Float64Array): void {
  const qx = q[o], qy = q[o + 1], qz = q[o + 2], qw = q[o + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out[0] = x + qw * tx + (qy * tz - qz * ty);
  out[1] = y + qw * ty + (qz * tx - qx * tz);
  out[2] = z + qw * tz + (qx * ty - qy * tx);
}
