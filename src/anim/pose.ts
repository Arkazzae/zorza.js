// Local poses as structure-of-arrays: translation (3), rotation (4, xyzw)
// and per-axis scale (3) per joint, in three Float32Arrays. Every function
// writes into caller-owned arrays and allocates nothing.
//
// Rotation blending is normalised linear interpolation with the shortest-path
// sign flip: exact enough for blend weights between nearby poses, and an
// unnormalised weighted lerp chain followed by one normalisation equals the
// normalised weighted sum of N quaternions (accumulatePose + normalizePose).
//
// The blend functions take an optional joint list: when given, only those
// joints are touched (a masked layer, or the joints an additive clip moves),
// so cost follows what a layer can change rather than the skeleton size.
//
// Morph weights (glTF "weights" channels; skeleton.ts weightCount) ride along
// in `w`: they blend, accumulate and add linearly, as translations do. A mask
// weighs weight i with its entry jointCount + i, or 0 when it has none (a mask
// of joints leaves the weights to the layers below). A skeleton without morph
// weights has an empty `w`, and every weights loop below runs zero times.

import type { Skeleton } from './skeleton.ts';

export interface Pose {
  readonly jointCount: number;
  readonly t: Float32Array;
  readonly r: Float32Array;
  readonly s: Float32Array;
  /** Morph weights (Skeleton.weightCount of them; empty for most skeletons). */
  readonly w: Float32Array;
}

export function createPose(jointCount: number, weightCount = 0): Pose {
  const r = new Float32Array(jointCount * 4);
  for (let j = 0; j < jointCount; j++) r[j * 4 + 3] = 1;
  const s = new Float32Array(jointCount * 3).fill(1);
  return { jointCount, t: new Float32Array(jointCount * 3), r, s, w: new Float32Array(weightCount) };
}

/** A pose whose arrays are views into `buffer` at `offset` (10 floats per joint, then the weights). Load time. */
export function createPoseIn(buffer: Float32Array, offset: number, jointCount: number, weightCount = 0): Pose {
  const t = buffer.subarray(offset, offset + jointCount * 3);
  const r = buffer.subarray(offset + jointCount * 3, offset + jointCount * 7);
  const s = buffer.subarray(offset + jointCount * 7, offset + jointCount * 10);
  const w = buffer.subarray(offset + jointCount * 10, offset + jointCount * 10 + weightCount);
  return { jointCount, t, r, s, w };
}

export const POSE_FLOATS_PER_JOINT = 10;

// Weights reach the blend loops through arrays: a double passed to a call V8
// does not inline is boxed (allocated). The number-argument functions are thin
// wrappers for convenience; engine code calls the *At forms.
const W = new Float64Array(1);

export function copyPose(out: Pose, a: Pose): void {
  out.t.set(a.t); out.r.set(a.r); out.s.set(a.s);
  if (out.w.length !== 0) out.w.set(a.w);
}

export function restPose(out: Pose, skel: Skeleton): void {
  out.t.set(skel.restT); out.r.set(skel.restR); out.s.set(skel.restS);
  if (out.w.length !== 0) out.w.set(skel.restW);
}

/**
 * out.w = a.w + (b.w − a.w) · k (blendPoseAt's weights), k = ws[wi] times the weight's mask entry (jointCount + i;
 * 0 when the mask has none), or ws[wi] without a mask. The weight comes through the array, as in the joint loops.
 */
function blendWeights(out: Pose, a: Pose, b: Pose, ws: ArrayLike<number>, wi: number, mask: Float32Array | null): void {
  const ow = out.w, aw = a.w, bw = b.w, first = out.jointCount, w = ws[wi];
  for (let i = 0; i < ow.length; i++) {
    const m = mask === null ? w : first + i < mask.length ? w * mask[first + i] : 0;
    ow[i] = m <= 0 ? aw[i] : aw[i] + (bw[i] - aw[i]) * m;
  }
}

/**
 * out = blend(a, b, w · mask[j]) per joint (mask null = 1). Rotations are
 * normalised; out may alias a or b. Joints with zero weight copy a; with a
 * joint list, joints outside it are left as they are in out.
 */
export function blendPose(out: Pose, a: Pose, b: Pose, w: number, mask: Float32Array | null, joints: Uint16Array | null = null): void {
  W[0] = w;
  blendPoseAt(out, a, b, W, 0, mask, joints);
}

/** blendPose with the weight read from ws[wi]. */
export function blendPoseAt(out: Pose, a: Pose, b: Pose, ws: ArrayLike<number>, wi: number, mask: Float32Array | null, joints: Uint16Array | null): void {
  const w = ws[wi];
  const count = joints === null ? out.jointCount : joints.length;
  const at = a.t, ar = a.r, as = a.s, bt = b.t, br = b.r, bs = b.s, ot = out.t, or = out.r, os = out.s;
  for (let i = 0; i < count; i++) {
    const j = joints === null ? i : joints[i];
    const k = mask === null ? w : w * mask[j];
    const t3 = j * 3, r4 = j * 4;
    if (k <= 0) {
      if (out !== a) {
        ot[t3] = at[t3]; ot[t3 + 1] = at[t3 + 1]; ot[t3 + 2] = at[t3 + 2];
        or[r4] = ar[r4]; or[r4 + 1] = ar[r4 + 1]; or[r4 + 2] = ar[r4 + 2]; or[r4 + 3] = ar[r4 + 3];
        os[t3] = as[t3]; os[t3 + 1] = as[t3 + 1]; os[t3 + 2] = as[t3 + 2];
      }
      continue;
    }
    const ka = 1 - k;
    ot[t3] = at[t3] * ka + bt[t3] * k;
    ot[t3 + 1] = at[t3 + 1] * ka + bt[t3 + 1] * k;
    ot[t3 + 2] = at[t3 + 2] * ka + bt[t3 + 2] * k;
    os[t3] = as[t3] * ka + bs[t3] * k;
    os[t3 + 1] = as[t3 + 1] * ka + bs[t3 + 1] * k;
    os[t3 + 2] = as[t3 + 2] * ka + bs[t3 + 2] * k;
    const ax = ar[r4], ay = ar[r4 + 1], az = ar[r4 + 2], aw = ar[r4 + 3];
    let bx = br[r4], by = br[r4 + 1], bz = br[r4 + 2], bw = br[r4 + 3];
    if (ax * bx + ay * by + az * bz + aw * bw < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw; }
    const x = ax * ka + bx * k, y = ay * ka + by * k, z = az * ka + bz * k, ww = aw * ka + bw * k;
    const l = x * x + y * y + z * z + ww * ww;
    const il = l > 0 ? 1 / Math.sqrt(l) : 0;
    or[r4] = x * il; or[r4 + 1] = y * il; or[r4 + 2] = z * il; or[r4 + 3] = ww * il;
  }
  if (out.w.length !== 0) blendWeights(out, a, b, ws, wi, mask);
}

/**
 * acc = lerp(acc, b, w) without normalising rotations (b's rotation is
 * flipped into acc's hemisphere). Feeding contributions with
 * w = weight_i / (sum of weights so far) leaves acc = Σ wᵢ·poseᵢ / Σ wᵢ;
 * normalizePose then gives the normalised weighted blend.
 */
export function accumulatePose(acc: Pose, b: Pose, w: number, joints: Uint16Array | null = null): void {
  W[0] = w;
  accumulatePoseAt(acc, b, W, 0, joints);
}

/** accumulatePose with the weight read from ws[wi]. */
export function accumulatePoseAt(acc: Pose, b: Pose, ws: ArrayLike<number>, wi: number, joints: Uint16Array | null): void {
  const w = ws[wi];
  const n = acc.jointCount, ka = 1 - w;
  const at = acc.t, ar = acc.r, as = acc.s, bt = b.t, br = b.r, bs = b.s;
  if (joints !== null) {
    for (let i = 0; i < joints.length; i++) {
      const t3 = joints[i] * 3;
      at[t3] = at[t3] * ka + bt[t3] * w; at[t3 + 1] = at[t3 + 1] * ka + bt[t3 + 1] * w; at[t3 + 2] = at[t3 + 2] * ka + bt[t3 + 2] * w;
      as[t3] = as[t3] * ka + bs[t3] * w; as[t3 + 1] = as[t3 + 1] * ka + bs[t3 + 1] * w; as[t3 + 2] = as[t3 + 2] * ka + bs[t3 + 2] * w;
    }
  } else {
    for (let i = 0, e = n * 3; i < e; i++) {
      at[i] = at[i] * ka + bt[i] * w;
      as[i] = as[i] * ka + bs[i] * w;
    }
  }
  const count = joints === null ? n : joints.length;
  for (let i = 0; i < count; i++) {
    const r4 = (joints === null ? i : joints[i]) * 4;
    const ax = ar[r4], ay = ar[r4 + 1], az = ar[r4 + 2], aw = ar[r4 + 3];
    const bx = br[r4], by = br[r4 + 1], bz = br[r4 + 2], bw = br[r4 + 3];
    const kb = ax * bx + ay * by + az * bz + aw * bw < 0 ? -w : w;
    ar[r4] = ax * ka + bx * kb; ar[r4 + 1] = ay * ka + by * kb; ar[r4 + 2] = az * ka + bz * kb; ar[r4 + 3] = aw * ka + bw * kb;
  }
  const aw = acc.w, bw = b.w;
  for (let i = 0; i < aw.length; i++) aw[i] = aw[i] * ka + bw[i] * w;
}

export function normalizePose(p: Pose, joints: Uint16Array | null = null): void {
  const r = p.r;
  const count = joints === null ? p.jointCount : joints.length;
  for (let i = 0; i < count; i++) {
    const r4 = (joints === null ? i : joints[i]) * 4;
    const x = r[r4], y = r[r4 + 1], z = r[r4 + 2], w = r[r4 + 3];
    const l = x * x + y * y + z * z + w * w;
    if (l > 0) {
      const il = 1 / Math.sqrt(l);
      r[r4] = x * il; r[r4 + 1] = y * il; r[r4 + 2] = z * il; r[r4 + 3] = w * il;
    } else {
      r[r4] = 0; r[r4 + 1] = 0; r[r4 + 2] = 0; r[r4 + 3] = 1;
    }
  }
}

/**
 * Additive delta of `pose` relative to `reference`, per joint in local space:
 * t − tRef, conj(rRef)·r (w ≥ 0), s / sRef. Applying it to `reference` with
 * weight 1 gives `pose` back. out may alias pose.
 */
export function additiveDelta(out: Pose, pose: Pose, reference: Pose, joints: Uint16Array | null = null): void {
  const count = joints === null ? out.jointCount : joints.length;
  const pt = pose.t, pr = pose.r, ps = pose.s, ft = reference.t, fr = reference.r, fs = reference.s;
  const ot = out.t, or = out.r, os = out.s;
  for (let i = 0; i < count; i++) {
    const j = joints === null ? i : joints[i];
    const t3 = j * 3, r4 = j * 4;
    ot[t3] = pt[t3] - ft[t3]; ot[t3 + 1] = pt[t3 + 1] - ft[t3 + 1]; ot[t3 + 2] = pt[t3 + 2] - ft[t3 + 2];
    os[t3] = fs[t3] !== 0 ? ps[t3] / fs[t3] : 1;
    os[t3 + 1] = fs[t3 + 1] !== 0 ? ps[t3 + 1] / fs[t3 + 1] : 1;
    os[t3 + 2] = fs[t3 + 2] !== 0 ? ps[t3 + 2] / fs[t3 + 2] : 1;
    // conj(a) · b
    const ax = -fr[r4], ay = -fr[r4 + 1], az = -fr[r4 + 2], aw = fr[r4 + 3];
    const bx = pr[r4], by = pr[r4 + 1], bz = pr[r4 + 2], bw = pr[r4 + 3];
    let x = aw * bx + ax * bw + ay * bz - az * by;
    let y = aw * by - ax * bz + ay * bw + az * bx;
    let z = aw * bz + ax * by - ay * bx + az * bw;
    let w = aw * bw - ax * bx - ay * by - az * bz;
    if (w < 0) { x = -x; y = -y; z = -z; w = -w; }
    or[r4] = x; or[r4 + 1] = y; or[r4 + 2] = z; or[r4 + 3] = w;
  }
  const ow = out.w, pw = pose.w, fw = reference.w;
  for (let i = 0; i < ow.length; i++) ow[i] = pw[i] - fw[i];
}

/**
 * out = base ∘ delta^(w·mask[j]): t + k·Δt, r · nlerp(identity, Δr, k),
 * s · (1 + k·(Δs − 1)). Zero weight leaves base untouched. out may alias base.
 */
export function applyAdditive(out: Pose, base: Pose, delta: Pose, w: number, mask: Float32Array | null, joints: Uint16Array | null = null): void {
  W[0] = w;
  applyAdditiveAt(out, base, delta, W, 0, mask, joints);
}

/** applyAdditive with the weight read from ws[wi]. */
export function applyAdditiveAt(out: Pose, base: Pose, delta: Pose, ws: ArrayLike<number>, wi: number, mask: Float32Array | null, joints: Uint16Array | null): void {
  const w = ws[wi];
  const count = joints === null ? out.jointCount : joints.length;
  const bt = base.t, br = base.r, bs = base.s, dt = delta.t, dr = delta.r, ds = delta.s;
  const ot = out.t, or = out.r, os = out.s;
  for (let i = 0; i < count; i++) {
    const j = joints === null ? i : joints[i];
    const k = mask === null ? w : w * mask[j];
    const t3 = j * 3, r4 = j * 4;
    if (k <= 0) {
      if (out !== base) {
        ot[t3] = bt[t3]; ot[t3 + 1] = bt[t3 + 1]; ot[t3 + 2] = bt[t3 + 2];
        or[r4] = br[r4]; or[r4 + 1] = br[r4 + 1]; or[r4 + 2] = br[r4 + 2]; or[r4 + 3] = br[r4 + 3];
        os[t3] = bs[t3]; os[t3 + 1] = bs[t3 + 1]; os[t3 + 2] = bs[t3 + 2];
      }
      continue;
    }
    ot[t3] = bt[t3] + dt[t3] * k; ot[t3 + 1] = bt[t3 + 1] + dt[t3 + 1] * k; ot[t3 + 2] = bt[t3 + 2] + dt[t3 + 2] * k;
    os[t3] = bs[t3] * (1 + (ds[t3] - 1) * k);
    os[t3 + 1] = bs[t3 + 1] * (1 + (ds[t3 + 1] - 1) * k);
    os[t3 + 2] = bs[t3 + 2] * (1 + (ds[t3 + 2] - 1) * k);
    // q = nlerp(identity, Δr, k); Δr.w ≥ 0 so identity is in its hemisphere.
    let qx = dr[r4] * k, qy = dr[r4 + 1] * k, qz = dr[r4 + 2] * k, qw = 1 - k + dr[r4 + 3] * k;
    const ql = qx * qx + qy * qy + qz * qz + qw * qw;
    const iq = ql > 0 ? 1 / Math.sqrt(ql) : 0;
    qx *= iq; qy *= iq; qz *= iq; qw *= iq;
    const ax = br[r4], ay = br[r4 + 1], az = br[r4 + 2], aw = br[r4 + 3];
    let x = aw * qx + ax * qw + ay * qz - az * qy;
    let y = aw * qy - ax * qz + ay * qw + az * qx;
    let z = aw * qz + ax * qy - ay * qx + az * qw;
    let ww = aw * qw - ax * qx - ay * qy - az * qz;
    const l = x * x + y * y + z * z + ww * ww;
    const il = l > 0 ? 1 / Math.sqrt(l) : 0;
    x *= il; y *= il; z *= il; ww *= il;
    or[r4] = x; or[r4 + 1] = y; or[r4 + 2] = z; or[r4 + 3] = ww;
  }
  if (out.w.length !== 0) addWeights(out, base, delta, ws, wi, mask);
}

/** out.w = base.w + delta.w · k (applyAdditiveAt's weights), k as in blendWeights. */
function addWeights(out: Pose, base: Pose, delta: Pose, ws: ArrayLike<number>, wi: number, mask: Float32Array | null): void {
  const ow = out.w, bw = base.w, dw = delta.w, first = out.jointCount, w = ws[wi];
  for (let i = 0; i < ow.length; i++) {
    const m = mask === null ? w : first + i < mask.length ? w * mask[first + i] : 0;
    ow[i] = m <= 0 ? bw[i] : bw[i] + dw[i] * m;
  }
}

/** Largest per-joint difference between two poses (translation/scale units and quaternion distance 1 − |dot|). */
export function poseDistance(a: Pose, b: Pose): number {
  let d = 0;
  for (let i = 0, e = a.jointCount * 3; i < e; i++) {
    d = Math.max(d, Math.abs(a.t[i] - b.t[i]), Math.abs(a.s[i] - b.s[i]));
  }
  for (let r4 = 0, e = a.jointCount * 4; r4 < e; r4 += 4) {
    const dot = a.r[r4] * b.r[r4] + a.r[r4 + 1] * b.r[r4 + 1] + a.r[r4 + 2] * b.r[r4 + 2] + a.r[r4 + 3] * b.r[r4 + 3];
    d = Math.max(d, 1 - Math.abs(dot));
  }
  for (let i = 0; i < a.w.length; i++) d = Math.max(d, Math.abs(a.w[i] - b.w[i]));
  return d;
}
