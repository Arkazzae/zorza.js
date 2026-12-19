// Analytic two-bone IK (arm: upper arm → forearm → hand; leg: thigh → shin →
// foot) with a pole target, applied to the local pose after sampling.
//
// Solve in model space, then write local rotations:
//   1. open or close the middle joint so |end − root| equals the clamped
//      target distance (law of cosines, both rotations about the bend-plane
//      normal, so the distance is exact);
//   2. swing the root so the end points at the target;
//   3. twist the root about root→target so the middle joint points at the pole;
//   4. optionally give the end joint the target's model-space rotation.
// Unreachable targets clamp the reach just short of full extension, so the
// limb points at the target without a singular straight joint and without NaNs.

import { EngineError } from '../core/assert.ts';
import { jointIndex, type Skeleton } from './skeleton.ts';
import type { Pose } from './pose.ts';
import { axisAngle, chainPath, modelRotation, refreshPath, rotateJointModel, shortestArc, worldToModel } from './rig.ts';

export interface TwoBoneIKDesc {
  /** Upper joint (shoulder/hip side), middle joint (elbow/knee) and end joint (hand/foot). */
  root: string | number;
  mid: string | number;
  end: string | number;
  /** Blend with the animated pose, 0..1 (default 1). */
  weight?: number;
  /** Reach is clamped to this fraction of the full limb length (default 0.999). */
  maxReach?: number;
}

export interface TwoBoneIK {
  readonly root: number;
  readonly mid: number;
  readonly end: number;
  /** Model→world instance transform is applied by the caller; targets here are in world space. */
  readonly target: Float32Array;
  /** Pole target in world space; when unset (NaN) the current bend plane is kept. */
  readonly pole: Float32Array;
  /** Optional end rotation in world space (xyzw); NaN = keep the animated rotation. */
  readonly endRotation: Float32Array;
  weight: number;
  maxReach: number;
  enabled: boolean;
  /** Joints from root down to end, for refreshing model matrices. */
  readonly path: Int32Array;
  /** Joints from mid down to end. */
  readonly lowerPath: Int32Array;
}

export function createTwoBoneIK(skel: Skeleton, desc: TwoBoneIKDesc): TwoBoneIK {
  const root = jointIndex(skel, desc.root), mid = jointIndex(skel, desc.mid), end = jointIndex(skel, desc.end);
  const path = chainPath(skel, root, end);
  if (!path.includes(mid)) throw new EngineError(`two-bone IK: '${skel.names[mid]}' is not between '${skel.names[root]}' and '${skel.names[end]}'`);
  return {
    root, mid, end,
    target: new Float32Array(3), pole: new Float32Array([NaN, NaN, NaN]), endRotation: new Float32Array([NaN, NaN, NaN, NaN]),
    weight: desc.weight ?? 1, maxReach: desc.maxReach ?? 0.999, enabled: true,
    path, lowerPath: chainPath(skel, mid, end),
  };
}

const q = new Float64Array(16);
const v = new Float64Array(16);
const saved = new Float64Array(12);

function clamp1(x: number): number {
  return x < -1 ? -1 : x > 1 ? 1 : x;
}

/**
 * Solves one limb. `model` must be current for the limb's joints (and their
 * ancestors); on return the local pose of root and mid (and end, with an end
 * rotation) is changed and the model matrices along the limb are refreshed.
 * `world` is the instance transform (8 floats, as the renderer's).
 */
export function solveTwoBoneIK(skel: Skeleton, pose: Pose, model: Float64Array, ik: TwoBoneIK, world: Float32Array): void {
  if (!ik.enabled || !(ik.weight > 0)) return;
  const a = ik.root * 12, b = ik.mid * 12, c = ik.end * 12;
  const r = pose.r;
  const orientEnd = !Number.isNaN(ik.endRotation[0]);
  if (ik.weight < 1) for (let i = 0; i < 4; i++) {
    saved[i] = r[ik.root * 4 + i];
    saved[4 + i] = r[ik.mid * 4 + i];
    if (orientEnd) saved[8 + i] = r[ik.end * 4 + i];
  }
  worldToModel(world, ik.target, 0, v, 9);
  const tx = v[9], ty = v[10], tz = v[11];
  const hasPole = ik.pole[0] === ik.pole[0];
  if (hasPole) worldToModel(world, ik.pole, 0, v, 12);
  let ax = model[a + 3], ay = model[a + 7], az = model[a + 11];
  let bx = model[b + 3], by = model[b + 7], bz = model[b + 11];
  let cx = model[c + 3], cy = model[c + 7], cz = model[c + 11];
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const bcx = cx - bx, bcy = cy - by, bcz = cz - bz;
  const lab = Math.sqrt(abx * abx + aby * aby + abz * abz);
  const lcb = Math.sqrt(bcx * bcx + bcy * bcy + bcz * bcz);
  if (!(lab > 1e-9) || !(lcb > 1e-9)) return;
  const reachMax = (lab + lcb) * ik.maxReach;
  const reachMin = Math.abs(lab - lcb) + 1e-4 * (lab + lcb);
  let lat = Math.sqrt((tx - ax) * (tx - ax) + (ty - ay) * (ty - ay) + (tz - az) * (tz - az));
  lat = lat < reachMin ? reachMin : lat > reachMax ? reachMax : lat;

  // 1. Middle-joint angle and root opening, about the bend-plane normal.
  const acx = cx - ax, acy = cy - ay, acz = cz - az, lac = Math.sqrt(acx * acx + acy * acy + acz * acz);
  // A limb folded flat (equal bones, 180° bend) leaves ac with no direction: the root angle takes its limit, 90°.
  const folded = !(lac > 1e-9 * lab);
  const acAb0 = folded ? Math.PI / 2 : Math.acos(clamp1((acx * abx + acy * aby + acz * abz) / (lac * lab)));
  const baBc0 = Math.acos(clamp1(-(abx * bcx + aby * bcy + abz * bcz) / (lab * lcb)));
  const acAb1 = Math.acos(clamp1((lab * lab + lat * lat - lcb * lcb) / (2 * lab * lat)));
  const baBc1 = Math.acos(clamp1((lab * lab + lcb * lcb - lat * lat) / (2 * lab * lcb)));
  // Bend-plane normal n = (c − a) × (b − a); a straight limb takes the pole's plane, then any perpendicular.
  // A folded limb has no c − a: the plane through ab and the pole (c − a is taken towards the pole), then any perpendicular to ab.
  let nx = 0, ny = 0, nz = 0, nl = 0;
  if (folded) {
    if (hasPole) {
      const px = v[12] - ax, py = v[13] - ay, pz = v[14] - az;
      nx = py * abz - pz * aby; ny = pz * abx - px * abz; nz = px * aby - py * abx;
      nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (!(nl > 1e-9 * lab * Math.sqrt(px * px + py * py + pz * pz))) nl = 0;
    }
    if (!(nl > 0)) {
      nx = 0; ny = -abz; nz = aby; nl = Math.sqrt(ny * ny + nz * nz);
      if (!(nl > 1e-9 * lab)) { nx = abz; ny = 0; nz = -abx; nl = Math.sqrt(nx * nx + nz * nz); }
    }
  } else {
    nx = acy * abz - acz * aby; ny = acz * abx - acx * abz; nz = acx * aby - acy * abx;
    nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(nl >= 1e-9 * lab * lac)) {
      if (hasPole) {
        const px = v[12] - ax, py = v[13] - ay, pz = v[14] - az;
        nx = acy * pz - acz * py; ny = acz * px - acx * pz; nz = acx * py - acy * px;
        nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      }
      if (!(nl > 1e-9)) {
        nx = 0; ny = -acz; nz = acy; nl = Math.sqrt(ny * ny + nz * nz);
        if (!(nl > 1e-9)) { nx = acz; ny = 0; nz = -acx; nl = Math.sqrt(nx * nx + nz * nz); }
      }
    }
  }
  v[0] = nx / nl; v[1] = ny / nl; v[2] = nz / nl;
  v[3] = acAb1 - acAb0;
  axisAngle(v, 0, q, 0);
  rotateJointModel(skel, pose, model, ik.root, q, 0);
  refreshPath(skel, pose, model, ik.path);
  v[3] = baBc1 - baBc0;
  axisAngle(v, 0, q, 0);
  rotateJointModel(skel, pose, model, ik.mid, q, 0);
  refreshPath(skel, pose, model, ik.lowerPath);

  // 2. Swing the root so the end points at the target.
  ax = model[a + 3]; ay = model[a + 7]; az = model[a + 11];
  cx = model[c + 3]; cy = model[c + 7]; cz = model[c + 11];
  v[4] = cx - ax; v[5] = cy - ay; v[6] = cz - az;
  v[7] = tx - ax; v[8] = ty - ay; v[9] = tz - az;
  shortestArc(v, 4, v, 7, q, 0);
  rotateJointModel(skel, pose, model, ik.root, q, 0);
  refreshPath(skel, pose, model, ik.path);

  // 3. Pole: twist about root→target so the middle joint faces the pole.
  if (hasPole) {
    let dx = tx - ax, dy = ty - ay, dz = tz - az;
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dl > 1e-9) {
      dx /= dl; dy /= dl; dz /= dl;
      bx = model[b + 3] - ax; by = model[b + 7] - ay; bz = model[b + 11] - az;
      let px = v[12] - ax, py = v[13] - ay, pz = v[14] - az;
      const bd = bx * dx + by * dy + bz * dz, pd = px * dx + py * dy + pz * dz;
      bx -= dx * bd; by -= dy * bd; bz -= dz * bd;
      px -= dx * pd; py -= dy * pd; pz -= dz * pd;
      if (bx * bx + by * by + bz * bz > 1e-18 && px * px + py * py + pz * pz > 1e-18) {
        // Signed angle about root→target (exact at 180°, where a shortest arc has no unique axis).
        const cx2 = by * pz - bz * py, cy2 = bz * px - bx * pz, cz2 = bx * py - by * px;
        v[0] = dx; v[1] = dy; v[2] = dz;
        v[3] = Math.atan2(cx2 * dx + cy2 * dy + cz2 * dz, bx * px + by * py + bz * pz);
        axisAngle(v, 0, q, 0);
        rotateJointModel(skel, pose, model, ik.root, q, 0);
        refreshPath(skel, pose, model, ik.path);
      }
    }
  }

  // 4. End rotation (world → model: conj(instance) · target), set via the delta to the current model rotation.
  if (orientEnd) {
    const wx = world[4], wy = world[5], wz = world[6], ww = world[7];
    const ex = ik.endRotation[0], ey = ik.endRotation[1], ez = ik.endRotation[2], ew = ik.endRotation[3];
    // m = conj(W) · E
    const mx = ww * ex - wx * ew - wy * ez + wz * ey;
    const my = ww * ey + wx * ez - wy * ew - wz * ex;
    const mz = ww * ez - wx * ey + wy * ex - wz * ew;
    const mw = ww * ew + wx * ex + wy * ey + wz * ez;
    modelRotation(skel, model, ik.end, q, 4);
    // delta = m · conj(current)
    const cx2 = -q[4], cy2 = -q[5], cz2 = -q[6], cw2 = q[7];
    q[8] = mw * cx2 + mx * cw2 + my * cz2 - mz * cy2;
    q[9] = mw * cy2 - mx * cz2 + my * cw2 + mz * cx2;
    q[10] = mw * cz2 + mx * cy2 - my * cx2 + mz * cw2;
    q[11] = mw * cw2 - mx * cx2 - my * cy2 - mz * cz2;
    rotateJointModel(skel, pose, model, ik.end, q, 8);
    refreshPath(skel, pose, model, ik.lowerPath);
  }

  // Partial weight: blend every edited local rotation back towards the animated rotations.
  if (ik.weight < 1) {
    const w = ik.weight;
    for (let i = 0; i < (orientEnd ? 3 : 2); i++) {
      const s = i * 4, o = (i === 0 ? ik.root : i === 1 ? ik.mid : ik.end) * 4;
      let x = r[o], y = r[o + 1], z = r[o + 2], ww = r[o + 3];
      const d = x * saved[s] + y * saved[s + 1] + z * saved[s + 2] + ww * saved[s + 3];
      const k = d < 0 ? -w : w, ka = 1 - w;
      x = saved[s] * ka + x * k; y = saved[s + 1] * ka + y * k; z = saved[s + 2] * ka + z * k; ww = saved[s + 3] * ka + ww * k;
      const il = 1 / Math.sqrt(x * x + y * y + z * z + ww * ww);
      r[o] = x * il; r[o + 1] = y * il; r[o + 2] = z * il; r[o + 3] = ww * il;
    }
    refreshPath(skel, pose, model, ik.path);
  }
}
