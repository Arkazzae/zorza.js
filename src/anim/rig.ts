// Helpers shared by the procedural layers (IK, look-at, springs): reading
// joint frames from model matrices, applying a model-space rotation to a
// joint's local rotation, and refreshing model matrices along a chain.
// Scalars in, results in caller arrays or module scratch; no allocation.

import { EngineError } from '../core/assert.ts';
import type { Skeleton } from './skeleton.ts';
import { rowsToQuat } from './skeleton.ts';
import type { Pose } from './pose.ts';

const pq = new Float64Array(4);

/** Model-space rotation of joint j (its parent's when j < 0 means the skeleton root) into out[o..o+4). */
export function modelRotation(skel: Skeleton, model: Float64Array, j: number, out: Float64Array, o: number): void {
  if (j < 0) rowsToQuat(out, o, skel.root, 0);
  else rowsToQuat(out, o, model, j * 12);
}

/**
 * Rotates joint j about its own pivot by the model-space unit quaternion at
 * q[qo..qo+4): local' = conj(P) · R · P · local, with P the parent's model
 * rotation. Model matrices are not refreshed (see refreshPath).
 * (Vectors travel in arrays throughout this module: doubles passed as
 * arguments to calls V8 does not inline are boxed, i.e. allocated.)
 */
export function rotateJointModel(skel: Skeleton, pose: Pose, model: Float64Array, j: number, q: Float64Array, qo: number): void {
  modelRotation(skel, model, skel.parents[j], pq, 0);
  const rx = q[qo], ry = q[qo + 1], rz = q[qo + 2], rw = q[qo + 3];
  const px = pq[0], py = pq[1], pz = pq[2], pw = pq[3];
  // a = conj(P) · R
  const ax = pw * rx - px * rw - py * rz + pz * ry;
  const ay = pw * ry + px * rz - py * rw - pz * rx;
  const az = pw * rz - px * ry + py * rx - pz * rw;
  const aw = pw * rw + px * rx + py * ry + pz * rz;
  // b = a · P
  const bx = aw * px + ax * pw + ay * pz - az * py;
  const by = aw * py - ax * pz + ay * pw + az * px;
  const bz = aw * pz + ax * py - ay * px + az * pw;
  const bw = aw * pw - ax * px - ay * py - az * pz;
  // local' = b · local
  const r = pose.r, o = j * 4;
  const lx = r[o], ly = r[o + 1], lz = r[o + 2], lw = r[o + 3];
  let x = bw * lx + bx * lw + by * lz - bz * ly;
  let y = bw * ly - bx * lz + by * lw + bz * lx;
  let z = bw * lz + bx * ly - by * lx + bz * lw;
  let w = bw * lw - bx * lx - by * ly - bz * lz;
  const il = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
  x *= il; y *= il; z *= il; w *= il;
  r[o] = x; r[o + 1] = y; r[o + 2] = z; r[o + 3] = w;
}

/** Recomputes model[j] from its parent's model matrix and the local pose. */
export function refreshJoint(skel: Skeleton, pose: Pose, model: Float64Array, j: number): void {
  const T = pose.t, R = pose.r, S = pose.s, t3 = j * 3, r4 = j * 4;
  const qx = R[r4], qy = R[r4 + 1], qz = R[r4 + 2], qw = R[r4 + 3];
  const sx = S[t3], sy = S[t3 + 1], sz = S[t3 + 2];
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  const l00 = (1 - (yy + zz)) * sx, l01 = (xy - wz) * sy, l02 = (xz + wy) * sz, l03 = T[t3];
  const l10 = (xy + wz) * sx, l11 = (1 - (xx + zz)) * sy, l12 = (yz - wx) * sz, l13 = T[t3 + 1];
  const l20 = (xz - wy) * sx, l21 = (yz + wx) * sy, l22 = (1 - (xx + yy)) * sz, l23 = T[t3 + 2];
  const p = skel.parents[j];
  const P = p < 0 ? skel.root : model, po = p < 0 ? 0 : p * 12;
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

/**
 * Recomputes the model matrices on the path from `top` down to `bottom`
 * (top must be an ancestor of or equal to bottom). `path` is the precomputed
 * joint list in top-down order (chainPath).
 */
export function refreshPath(skel: Skeleton, pose: Pose, model: Float64Array, path: Int32Array): void {
  for (let i = 0; i < path.length; i++) refreshJoint(skel, pose, model, path[i]);
}

/** Joints from `top` down to `bottom` inclusive (top-down). Load time. */
export function chainPath(skel: Skeleton, top: number, bottom: number): Int32Array {
  const list: number[] = [];
  for (let j = bottom; ; j = skel.parents[j]) {
    if (j < 0) throw new EngineError(`joint ${top} is not an ancestor of joint ${bottom}`);
    list.push(j);
    if (j === top) break;
  }
  return Int32Array.from(list.reverse());
}

/**
 * Shortest-arc unit quaternion rotating direction a[ao..ao+3) onto b[bo..bo+3)
 * into out[oo..oo+4). Opposite directions rotate π about an axis perpendicular
 * to a; zero vectors give the identity.
 */
export function shortestArc(a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number, out: Float64Array, oo: number): void {
  let ax = a[ao], ay = a[ao + 1], az = a[ao + 2], bx = b[bo], by = b[bo + 1], bz = b[bo + 2];
  const la = Math.sqrt(ax * ax + ay * ay + az * az), lb = Math.sqrt(bx * bx + by * by + bz * bz);
  if (!(la > 0) || !(lb > 0)) { out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0; out[oo + 3] = 1; return; }
  ax /= la; ay /= la; az /= la; bx /= lb; by /= lb; bz /= lb;
  const d = ax * bx + ay * by + az * bz;
  let x: number, y: number, z: number, w: number;
  if (d < -0.999999) {
    x = 0; y = -az; z = ay;
    if (y * y + z * z < 1e-12) { x = az; y = 0; z = -ax; }
    w = 0;
  } else {
    x = ay * bz - az * by; y = az * bx - ax * bz; z = ax * by - ay * bx; w = 1 + d;
  }
  const il = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
  out[oo] = x * il; out[oo + 1] = y * il; out[oo + 2] = z * il; out[oo + 3] = w * il;
}

/**
 * q^t as the exact slerp from identity (q made w ≥ 0 first), t = ts[ti], into out[oo..].
 */
export function scaleRotation(q: Float64Array, qo: number, ts: ArrayLike<number>, ti: number, out: Float64Array, oo: number): void {
  const t = ts[ti];
  let x = q[qo], y = q[qo + 1], z = q[qo + 2], w = q[qo + 3];
  if (w < 0) { x = -x; y = -y; z = -z; w = -w; }
  const half = Math.acos(w > 1 ? 1 : w);
  const s = Math.sin(half);
  if (s < 1e-9) { out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0; out[oo + 3] = 1; return; }
  const k = Math.sin(half * t) / s;
  out[oo] = x * k; out[oo + 1] = y * k; out[oo + 2] = z * k; out[oo + 3] = Math.cos(half * t);
}

/** Rotates v[vo..vo+3) by unit quaternion q[qo..qo+4) into out[oo..oo+3) (out may alias v). */
export function rotateVec(q: ArrayLike<number>, qo: number, v: ArrayLike<number>, vo: number, out: Float64Array, oo: number): void {
  const qx = q[qo], qy = q[qo + 1], qz = q[qo + 2], qw = q[qo + 3];
  const x = v[vo], y = v[vo + 1], z = v[vo + 2];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out[oo] = x + qw * tx + (qy * tz - qz * ty);
  out[oo + 1] = y + qw * ty + (qz * tx - qx * tz);
  out[oo + 2] = z + qw * tz + (qx * ty - qy * tx);
}

/** Unit quaternion for a rotation of src[so+3] radians about the unit axis src[so..so+3), into out[oo..]. */
export function axisAngle(src: ArrayLike<number>, so: number, out: Float64Array, oo: number): void {
  const h = src[so + 3] * 0.5, s = Math.sin(h);
  out[oo] = src[so] * s; out[oo + 1] = src[so + 1] * s; out[oo + 2] = src[so + 2] * s; out[oo + 3] = Math.cos(h);
}

/**
 * Instance (world) transform as the renderer stores it: px, py, pz, scale,
 * qx, qy, qz, qw. World point p[po..] into model space: R⁻¹ · (p − t) / s.
 */
export function worldToModel(world: Float32Array, p: ArrayLike<number>, po: number, out: Float64Array, oo: number): void {
  const s = world[3] !== 0 ? 1 / world[3] : 1;
  const qx = -world[4], qy = -world[5], qz = -world[6], qw = world[7];
  const x = (p[po] - world[0]) * s, y = (p[po + 1] - world[1]) * s, z = (p[po + 2] - world[2]) * s;
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out[oo] = x + qw * tx + (qy * tz - qz * ty);
  out[oo + 1] = y + qw * ty + (qz * tx - qx * tz);
  out[oo + 2] = z + qw * tz + (qx * ty - qy * tx);
}

/** Model-space point p[po..] to world space with the instance transform. */
export function modelToWorld(world: Float32Array, p: ArrayLike<number>, po: number, out: Float64Array, oo: number): void {
  const s = world[3], qx = world[4], qy = world[5], qz = world[6], qw = world[7];
  const x = p[po] * s, y = p[po + 1] * s, z = p[po + 2] * s;
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out[oo] = x + qw * tx + (qy * tz - qz * ty) + world[0];
  out[oo + 1] = y + qw * ty + (qz * tx - qx * tz) + world[1];
  out[oo + 2] = z + qw * tz + (qx * ty - qy * tx) + world[2];
}

/** Model-space direction v[vo..] to world space (rotation only). */
export function modelDirToWorld(world: Float32Array, v: ArrayLike<number>, vo: number, out: Float64Array, oo: number): void {
  rotateVec(world, 4, v, vo, out, oo);
}
