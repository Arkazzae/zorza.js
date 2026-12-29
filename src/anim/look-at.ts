// Look-at / aim distributed over a chain of joints (spine → neck → head, or a
// single eye), with yaw and pitch limits and exponential smoothing.
//
// The direction to the target is measured from the eye point, clamped in the
// frame of the chain's parent (so limits follow the body, not the world),
// smoothed over time, and then each chain joint takes its share of the
// remaining rotation, tip last: joint i rotates by fraction wᵢ / Σ_{k≥i} wₖ of
// the shortest arc from the tip's current forward axis to the look direction,
// so the tip ends exactly on the (clamped) direction at full weight.

import { EngineError } from '../core/assert.ts';
import { jointIndex, mirrors, restLocal, type Skeleton } from './skeleton.ts';
import type { Pose } from './pose.ts';
import { chainPath, modelRotation, refreshPath, rotateJointModel, rotateVec, scaleRotation, shortestArc, worldToModel } from './rig.ts';

export interface LookAtDesc {
  /** Root → tip; weights are relative shares (default equal). */
  chain: readonly { joint: string | number; weight?: number }[];
  /** Model-space direction the tip faces in the rest pose (default +Z, the glTF forward). */
  forward?: readonly number[];
  /** Model-space up in the rest pose (default +Y). */
  up?: readonly number[];
  /** Eye point as a model-space offset from the tip joint in the rest pose (default 0). */
  eyeOffset?: readonly number[];
  /** Limits in radians, relative to the chain parent's frame (defaults 70° and 40°). */
  maxYaw?: number;
  maxPitch?: number;
  /** Smoothing rate of the look direction in 1/s (0 = follow instantly; default 8). */
  smoothing?: number;
  weight?: number;
}

export interface LookAt {
  readonly chain: Int32Array;
  readonly fraction: Float32Array;
  /** Per chain joint, the joints from it down to the tip. */
  readonly paths: readonly Int32Array[];
  /** Chain parent (−1: the skeleton root) and its rest model rotation. */
  readonly ref: number;
  readonly refRest: Float64Array;
  /** Whether the rest matrices of the chain parent and of the tip mirror. */
  readonly refMirrored: boolean;
  readonly tipMirrored: boolean;
  /** Tip forward axis and eye offset in the tip's local frame (offset includes the inverse rest scale). */
  readonly localForward: Float64Array;
  readonly localEye: Float64Array;
  /** Model-space rest forward and up. */
  readonly forward: Float64Array;
  readonly up: Float64Array;
  /** World-space target. */
  readonly target: Float32Array;
  maxYaw: number;
  maxPitch: number;
  smoothing: number;
  weight: number;
  enabled: boolean;
  /** Seconds since the last solve, for smoothing (the world sets it every update). */
  dt: number;
  /** Smoothed model-space look direction: NaN until the first solve, all zero from `restartLookAt` to the next one. */
  readonly dir: Float64Array;
}

function unit(v: readonly number[] | undefined, fallback: readonly number[]): Float64Array {
  const a = v ?? fallback;
  const l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
  if (!(l > 0)) throw new EngineError('look-at: zero axis');
  return Float64Array.from([a[0] / l, a[1] / l, a[2] / l]);
}

export function createLookAt(skel: Skeleton, desc: LookAtDesc): LookAt {
  if (desc.chain.length === 0) throw new EngineError('look-at: empty chain');
  const chain = Int32Array.from(desc.chain.map((c) => jointIndex(skel, c.joint)));
  for (let i = 1; i < chain.length; i++) chainPath(skel, chain[i - 1], chain[i]); // throws unless each is an ancestor of the next
  const weights = desc.chain.map((c) => c.weight ?? 1);
  const fraction = new Float32Array(chain.length);
  for (let i = 0; i < chain.length; i++) {
    let rest = 0;
    for (let k = i; k < chain.length; k++) rest += weights[k];
    fraction[i] = i === chain.length - 1 ? 1 : rest > 0 ? weights[i] / rest : 0;
  }
  const tip = chain[chain.length - 1];
  const paths = Array.from(chain, (j) => chainPath(skel, j, tip));
  const forward = unit(desc.forward, [0, 0, 1]);
  const up = unit(desc.up, [0, 1, 0]);
  const ref = skel.parents[chain[0]];
  const refRest = new Float64Array(4);
  modelRotation(skel, skel.restModel, ref, refRest, 0);
  // Tip-local axes: conj(restModelR[tip]) applied to the model-space vectors.
  const tq = new Float64Array(4);
  tq[0] = -skel.restModelR[tip * 4]; tq[1] = -skel.restModelR[tip * 4 + 1]; tq[2] = -skel.restModelR[tip * 4 + 2]; tq[3] = skel.restModelR[tip * 4 + 3];
  const localForward = new Float64Array(3);
  rotateVec(tq, 0, forward, 0, localForward, 0);
  const e = desc.eyeOffset ?? [0, 0, 0];
  const localEye = new Float64Array(3);
  restLocal(skel.restModel, tip, e, localEye, 0);
  return {
    chain, fraction, paths, ref, refRest,
    refMirrored: ref < 0 ? mirrors(skel.root, 0) : mirrors(skel.restModel, ref * 12), tipMirrored: mirrors(skel.restModel, tip * 12),
    localForward, localEye, forward, up,
    target: new Float32Array(3),
    maxYaw: desc.maxYaw ?? (70 * Math.PI) / 180, maxPitch: desc.maxPitch ?? (40 * Math.PI) / 180,
    smoothing: desc.smoothing ?? 8, weight: desc.weight ?? 1, enabled: true, dt: 1 / 60,
    dir: new Float64Array([NaN, NaN, NaN]),
  };
}

/** For a layer that was off: its next solve eases from the direction of the pose it finds, not from the old one. */
export function restartLookAt(la: LookAt, neverSolved = true): void {
  if (neverSolved || la.dir[0] === la.dir[0]) la.dir.fill(0);
}

const s = new Float64Array(24);
const aim = new Float64Array(3);

/**
 * Solves one look-at for this frame (la.dt drives smoothing). `model` must be
 * current for the chain; on return the chain's local rotations are changed and
 * the model matrices from the chain root down to the tip are refreshed.
 */
export function solveLookAt(skel: Skeleton, pose: Pose, model: Float64Array, la: LookAt, world: Float32Array): void {
  if (!la.enabled || !(la.weight > 0)) return;
  const tip = la.chain[la.chain.length - 1], o = tip * 12;
  // Eye point and the direction to the target, in model space.
  const ex = model[o + 3] + model[o] * la.localEye[0] + model[o + 1] * la.localEye[1] + model[o + 2] * la.localEye[2];
  const ey = model[o + 7] + model[o + 4] * la.localEye[0] + model[o + 5] * la.localEye[1] + model[o + 6] * la.localEye[2];
  const ez = model[o + 11] + model[o + 8] * la.localEye[0] + model[o + 9] * la.localEye[1] + model[o + 10] * la.localEye[2];
  worldToModel(world, la.target, 0, s, 0);
  let dx = s[0] - ex, dy = s[1] - ey, dz = s[2] - ez;
  const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
  // A target on the eye (within 0.1 mm) has no direction: keep the animated pose.
  if (!(dl > 1e-4)) return;
  dx /= dl; dy /= dl; dz /= dl;
  // Reference frame: how the chain parent has turned since the rest pose.
  modelRotation(skel, model, la.ref, s, 4);
  const r = la.refRest;
  // delta = current · conj(rest)
  const cx = s[4], cy = s[5], cz = s[6], cw = s[7];
  const rx = -r[0], ry = -r[1], rz = -r[2], rw = r[3];
  s[8] = cw * rx + cx * rw + cy * rz - cz * ry;
  s[9] = cw * ry - cx * rz + cy * rw + cz * rx;
  s[10] = cw * rz + cx * ry - cy * rx + cz * rw;
  s[11] = cw * rw - cx * rx - cy * ry - cz * rz;
  rotateVec(s, 8, la.forward, 0, s, 12);
  rotateVec(s, 8, la.up, 0, s, 15);
  // An animated scale that mirrors where the rest pose does not (or the other way round) points these the other way,
  // which the quaternions cannot say.
  if ((la.ref < 0 ? mirrors(skel.root, 0) : mirrors(model, la.ref * 12)) !== la.refMirrored) for (let i = 12; i < 18; i++) s[i] = -s[i];
  const flip = mirrors(model, o) === la.tipMirrored ? 1 : -1;
  for (let i = 0; i < 3; i++) aim[i] = la.localForward[i] * flip;
  const fx = s[12], fy = s[13], fz = s[14], ux = s[15], uy = s[16], uz = s[17];
  // side = up × forward
  const sx = uy * fz - uz * fy, sy = uz * fx - ux * fz, sz = ux * fy - uy * fx;
  const df = dx * fx + dy * fy + dz * fz, ds = dx * sx + dy * sy + dz * sz, du = dx * ux + dy * uy + dz * uz;
  let yaw = Math.atan2(ds, df);
  let pitch = Math.asin(du < -1 ? -1 : du > 1 ? 1 : du);
  if (yaw > la.maxYaw) yaw = la.maxYaw; else if (yaw < -la.maxYaw) yaw = -la.maxYaw;
  if (pitch > la.maxPitch) pitch = la.maxPitch; else if (pitch < -la.maxPitch) pitch = -la.maxPitch;
  const cp = Math.cos(pitch), sp = Math.sin(pitch), cyw = Math.cos(yaw), syw = Math.sin(yaw);
  let lx = cp * (cyw * fx + syw * sx) + sp * ux;
  let ly = cp * (cyw * fy + syw * sy) + sp * uy;
  let lz = cp * (cyw * fz + syw * sz) + sp * uz;
  // Smoothing towards the clamped direction.
  const d = la.dir;
  if (d[0] === d[0] && la.smoothing > 0) {
    if (d[0] === 0 && d[1] === 0 && d[2] === 0) {
      modelRotation(skel, model, tip, s, 18);
      rotateVec(s, 18, aim, 0, d, 0);
    }
    const k = 1 - Math.exp(-la.smoothing * la.dt);
    let nx = d[0] + (lx - d[0]) * k, ny = d[1] + (ly - d[1]) * k, nz = d[2] + (lz - d[2]) * k;
    const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (nl > 1e-6) { nx /= nl; ny /= nl; nz /= nl; lx = nx; ly = ny; lz = nz; }
    else { lx = d[0]; ly = d[1]; lz = d[2]; }
  }
  d[0] = lx; d[1] = ly; d[2] = lz;
  // Distribute over the chain, tip last.
  for (let i = 0; i < la.chain.length; i++) {
    modelRotation(skel, model, tip, s, 18);
    rotateVec(s, 18, aim, 0, s, 0);
    shortestArc(s, 0, d, 0, s, 4);
    s[12] = la.fraction[i] * la.weight;
    scaleRotation(s, 4, s, 12, s, 8);
    rotateJointModel(skel, pose, model, la.chain[i], s, 8);
    refreshPath(skel, pose, model, la.paths[i]);
  }
}
