// Hierarchy and skinning-matrix output.
//
//   model[j] = (parent < 0 ? root : model[parent]) · T(j) · R(j) · S(j)
//   joint[j] = model[j] · inverseBind[j]       written into the renderer's array
//
// One forward loop over parents-first joints; locals are composed inline (no
// calls with many float arguments, which V8 boxes when it does not inline).
// Matrices are 3×4 rows (12 floats), the renderer's joint layout. Model-space
// matrices and inverse binds are Float64Array: no f32 rounding on every load
// and store in the hottest loops (measured ~20% faster than Float32Array).

import type { Skeleton } from './skeleton.ts';
import type { Pose } from './pose.ts';

/** Model-space matrices of every joint from the local pose. */
export function computeModel(skel: Skeleton, pose: Pose, model: Float64Array): void {
  computeModelRange(skel, pose, model, 0, null);
}

/**
 * Recomputes model[j] for j ≥ first when dirty[j] is set or its parent was
 * recomputed (dirty null = every joint from `first`). Flags of recomputed
 * joints are set, so callers can clear them afterwards.
 */
export function computeModelRange(skel: Skeleton, pose: Pose, model: Float64Array, first: number, dirty: Uint8Array | null): void {
  const n = skel.jointCount, parents = skel.parents, root = skel.root;
  const T = pose.t, R = pose.r, S = pose.s;
  for (let j = first; j < n; j++) {
    const p = parents[j];
    if (dirty !== null) {
      if (dirty[j] === 0 && (p < 0 || dirty[p] === 0)) continue;
      dirty[j] = 1;
    }
    const t3 = j * 3, r4 = j * 4;
    const qx = R[r4], qy = R[r4 + 1], qz = R[r4 + 2], qw = R[r4 + 3];
    const sx = S[t3], sy = S[t3 + 1], sz = S[t3 + 2];
    const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
    const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2;
    const wx = qw * x2, wy = qw * y2, wz = qw * z2;
    const l00 = (1 - (yy + zz)) * sx, l01 = (xy - wz) * sy, l02 = (xz + wy) * sz, l03 = T[t3];
    const l10 = (xy + wz) * sx, l11 = (1 - (xx + zz)) * sy, l12 = (yz - wx) * sz, l13 = T[t3 + 1];
    const l20 = (xz - wy) * sx, l21 = (yz + wx) * sy, l22 = (1 - (xx + yy)) * sz, l23 = T[t3 + 2];
    const P = p < 0 ? root : model, po = p < 0 ? 0 : p * 12;
    const a00 = P[po], a01 = P[po + 1], a02 = P[po + 2], a03 = P[po + 3];
    const a10 = P[po + 4], a11 = P[po + 5], a12 = P[po + 6], a13 = P[po + 7];
    const a20 = P[po + 8], a21 = P[po + 9], a22 = P[po + 10], a23 = P[po + 11];
    const o = j * 12;
    model[o] = a00 * l00 + a01 * l10 + a02 * l20;
    model[o + 1] = a00 * l01 + a01 * l11 + a02 * l21;
    model[o + 2] = a00 * l02 + a01 * l12 + a02 * l22;
    model[o + 3] = a00 * l03 + a01 * l13 + a02 * l23 + a03;
    model[o + 4] = a10 * l00 + a11 * l10 + a12 * l20;
    model[o + 5] = a10 * l01 + a11 * l11 + a12 * l21;
    model[o + 6] = a10 * l02 + a11 * l12 + a12 * l22;
    model[o + 7] = a10 * l03 + a11 * l13 + a12 * l23 + a13;
    model[o + 8] = a20 * l00 + a21 * l10 + a22 * l20;
    model[o + 9] = a20 * l01 + a21 * l11 + a22 * l21;
    model[o + 10] = a20 * l02 + a21 * l12 + a22 * l22;
    model[o + 11] = a20 * l03 + a21 * l13 + a22 * l23 + a23;
  }
}

/** joints[(offset + j) · 12] = model[j] · inverseBind[j] for every joint. */
export function writeSkin(skel: Skeleton, model: Float64Array, joints: Float32Array, offset: number): void {
  const n = skel.jointCount, ib = skel.inverseBind;
  for (let j = 0; j < n; j++) {
    const o = j * 12, w = (offset + j) * 12;
    const a00 = model[o], a01 = model[o + 1], a02 = model[o + 2], a03 = model[o + 3];
    const a10 = model[o + 4], a11 = model[o + 5], a12 = model[o + 6], a13 = model[o + 7];
    const a20 = model[o + 8], a21 = model[o + 9], a22 = model[o + 10], a23 = model[o + 11];
    const b00 = ib[o], b01 = ib[o + 1], b02 = ib[o + 2], b03 = ib[o + 3];
    const b10 = ib[o + 4], b11 = ib[o + 5], b12 = ib[o + 6], b13 = ib[o + 7];
    const b20 = ib[o + 8], b21 = ib[o + 9], b22 = ib[o + 10], b23 = ib[o + 11];
    joints[w] = a00 * b00 + a01 * b10 + a02 * b20;
    joints[w + 1] = a00 * b01 + a01 * b11 + a02 * b21;
    joints[w + 2] = a00 * b02 + a01 * b12 + a02 * b22;
    joints[w + 3] = a00 * b03 + a01 * b13 + a02 * b23 + a03;
    joints[w + 4] = a10 * b00 + a11 * b10 + a12 * b20;
    joints[w + 5] = a10 * b01 + a11 * b11 + a12 * b21;
    joints[w + 6] = a10 * b02 + a11 * b12 + a12 * b22;
    joints[w + 7] = a10 * b03 + a11 * b13 + a12 * b23 + a13;
    joints[w + 8] = a20 * b00 + a21 * b10 + a22 * b20;
    joints[w + 9] = a20 * b01 + a21 * b11 + a22 * b21;
    joints[w + 10] = a20 * b02 + a21 * b12 + a22 * b22;
    joints[w + 11] = a20 * b03 + a21 * b13 + a22 * b23 + a23;
  }
}

/**
 * writeSkin that stores only joints whose matrix changed (compared after
 * rounding to f32) and returns the changed range packed as
 * first · 65536 + count, or 0 when nothing changed (count ≥ 1 otherwise).
 */
export function writeSkinChanged(skel: Skeleton, model: Float64Array, joints: Float32Array, offset: number): number {
  const n = skel.jointCount, ib = skel.inverseBind, fr = Math.fround;
  let lo = -1, hi = -1;
  for (let j = 0; j < n; j++) {
    const o = j * 12, w = (offset + j) * 12;
    const a00 = model[o], a01 = model[o + 1], a02 = model[o + 2], a03 = model[o + 3];
    const a10 = model[o + 4], a11 = model[o + 5], a12 = model[o + 6], a13 = model[o + 7];
    const a20 = model[o + 8], a21 = model[o + 9], a22 = model[o + 10], a23 = model[o + 11];
    const b00 = ib[o], b01 = ib[o + 1], b02 = ib[o + 2], b03 = ib[o + 3];
    const b10 = ib[o + 4], b11 = ib[o + 5], b12 = ib[o + 6], b13 = ib[o + 7];
    const b20 = ib[o + 8], b21 = ib[o + 9], b22 = ib[o + 10], b23 = ib[o + 11];
    const m00 = fr(a00 * b00 + a01 * b10 + a02 * b20);
    const m01 = fr(a00 * b01 + a01 * b11 + a02 * b21);
    const m02 = fr(a00 * b02 + a01 * b12 + a02 * b22);
    const m03 = fr(a00 * b03 + a01 * b13 + a02 * b23 + a03);
    const m10 = fr(a10 * b00 + a11 * b10 + a12 * b20);
    const m11 = fr(a10 * b01 + a11 * b11 + a12 * b21);
    const m12 = fr(a10 * b02 + a11 * b12 + a12 * b22);
    const m13 = fr(a10 * b03 + a11 * b13 + a12 * b23 + a13);
    const m20 = fr(a20 * b00 + a21 * b10 + a22 * b20);
    const m21 = fr(a20 * b01 + a21 * b11 + a22 * b21);
    const m22 = fr(a20 * b02 + a21 * b12 + a22 * b22);
    const m23 = fr(a20 * b03 + a21 * b13 + a22 * b23 + a23);
    if (joints[w] === m00 && joints[w + 1] === m01 && joints[w + 2] === m02 && joints[w + 3] === m03
      && joints[w + 4] === m10 && joints[w + 5] === m11 && joints[w + 6] === m12 && joints[w + 7] === m13
      && joints[w + 8] === m20 && joints[w + 9] === m21 && joints[w + 10] === m22 && joints[w + 11] === m23) continue;
    joints[w] = m00; joints[w + 1] = m01; joints[w + 2] = m02; joints[w + 3] = m03;
    joints[w + 4] = m10; joints[w + 5] = m11; joints[w + 6] = m12; joints[w + 7] = m13;
    joints[w + 8] = m20; joints[w + 9] = m21; joints[w + 10] = m22; joints[w + 11] = m23;
    if (lo < 0) lo = j;
    hi = j;
  }
  return lo < 0 ? 0 : lo * 65536 + (hi - lo + 1);
}
