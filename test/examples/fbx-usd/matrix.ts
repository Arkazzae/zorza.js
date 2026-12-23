// Affine 4×4 matrices in float64, column major, column vectors: what composing a list of USD transform ops needs.
// A usda matrix4d is written row by row for row vectors, which is this layout read in order.

import * as quat from '../../../src/core/math/quat.ts';
import { rotate, type Quat, type Vec3 } from '../../../tools/fbx/scene.ts';

export interface Trs { readonly position: number[]; readonly rotation: number[]; readonly scale: number[] }

export const identity = (): number[] => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function mul(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return out;
}

export function compose(position: Vec3, q: Quat, s: Vec3): number[] {
  const out = identity();
  for (let c = 0; c < 3; c++) {
    const axis: Vec3 = [0, 0, 0];
    axis[c] = s[c];
    const v = rotate(q, axis);
    for (let r = 0; r < 3; r++) out[c * 4 + r] = v[r];
    out[12 + c] = position[c];
  }
  return out;
}

/** The inverse of an affine matrix, or null where it has none. */
export function invert(m: readonly number[]): number[] | null {
  const [a, b, c, , d, e, f, , g, h, i, , x, y, z] = m;
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!(Math.abs(det) > 1e-30)) return null;
  const k = 1 / det;
  const out = [A * k, (c * h - b * i) * k, (b * f - c * e) * k, 0, B * k, (a * i - c * g) * k, (c * d - a * f) * k, 0, C * k, (b * g - a * h) * k, (a * e - b * d) * k, 0, 0, 0, 0, 1];
  for (let r = 0; r < 3; r++) out[12 + r] = -(out[r] * x + out[4 + r] * y + out[8 + r] * z);
  return out;
}

/** Translation, rotation and scale of `m`; `exact` is false where `m` has shear or a zero axis. */
export function decompose(m: readonly number[]): Trs & { exact: boolean } {
  const scale = [0, 1, 2].map((c) => Math.hypot(m[c * 4], m[c * 4 + 1], m[c * 4 + 2]));
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
  if (det < 0) scale[0] = -scale[0];
  const r = new Float32Array(16);
  r[15] = 1;
  let exact = scale.every((v) => v !== 0);
  for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) r[c * 4 + k] = exact ? m[c * 4 + k] / scale[c] : c === k ? 1 : 0;
  for (const [a, b] of [[0, 4], [0, 8], [4, 8]]) {
    if (Math.abs(r[a] * r[b] + r[a + 1] * r[b + 1] + r[a + 2] * r[b + 2]) > 1e-5) exact = false;
  }
  return { position: [m[12], m[13], m[14]], rotation: Array.from(quat.fromMat4(quat.create(), r)), scale, exact };
}
