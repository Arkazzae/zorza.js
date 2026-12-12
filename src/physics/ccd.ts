// Continuous collision for bodies created with `ccd: true`.
//
// Speculative contacts (velocity-scaled, uncapped for these bodies) already
// stop most fast bodies at the first surface. This pass is the safety net
// for what they miss, typically thin bodies that rotate fast: after the step,
// each such body is swept from its start pose to its end pose against static
// and kinematic geometry by conservative advancement on GJK distances
// (closing speed bound along the separating normal). If it would have hit something it is put
// back at the time of impact, keeping its velocity, and the next step's
// speculative contact resolves the collision.

import { Convex, support } from './convex.ts';
import { gjk, GjkResult } from './gjk.ts';
import { acos, clamp, quatNormalize, quatToMat3 } from './math.ts';
import { collectTriangles, triangleWorld } from './mesh-collide.ts';
import { SHAPE_BOX, SHAPE_HEIGHTFIELD, SHAPE_MESH, SHAPE_PLANE } from './shapes.ts';
import { BF_AWAKE, BF_CCD, BODY_DYNAMIC, BODY_KINEMATIC, CF_SENSOR } from './store.ts';
import type { World } from './world.ts';

const cand = new Int32Array(1024);
const tris = new Int32Array(2048);
const triV = new Float64Array(9);
const moving = new Convex();
const other = new Convex();
const point = new Convex();
const gr = new GjkResult();
const seed = new Float64Array(3);
const q = new Float64Array(4);
const wq = new Float64Array(4);
const m9 = new Float64Array(9);
const wp = new Float64Array(3);
const sweptBox = new Float64Array(6);
/**
 * [current best fraction, |Δp|, maximum angular speed, target gap, collider reach, Δpx, Δpy, Δpz,
 * unit rotation axis x, y, z (zero when the rotation is too small to have one)]
 */
const S = new Float64Array(11);

/** Collider c of body b at fraction t of the step's motion, into `moving`. */
function poseAt(w: World, b: number, c: number, t: number): void {
  const B = w.bodies, C = w.colliders;
  const p0 = 3 * b, r0 = 4 * b;
  // Body pose: lerp position, nlerp rotation.
  const px = B.prevPos[p0] + (B.pos[p0] - B.prevPos[p0]) * t;
  const py = B.prevPos[p0 + 1] + (B.pos[p0 + 1] - B.prevPos[p0 + 1]) * t;
  const pz = B.prevPos[p0 + 2] + (B.pos[p0 + 2] - B.prevPos[p0 + 2]) * t;
  let ax = B.prevRot[r0], ay = B.prevRot[r0 + 1], az = B.prevRot[r0 + 2], aw = B.prevRot[r0 + 3];
  const bx = B.rot[r0], by = B.rot[r0 + 1], bz = B.rot[r0 + 2], bw = B.rot[r0 + 3];
  if (ax * bx + ay * by + az * bz + aw * bw < 0) { ax = -ax; ay = -ay; az = -az; aw = -aw; }
  q[0] = ax + (bx - ax) * t; q[1] = ay + (by - ay) * t; q[2] = az + (bz - az) * t; q[3] = aw + (bw - aw) * t;
  quatNormalize(q, 0);
  // Collider pose relative to the body.
  const lq = C.localRot, lo = 4 * c;
  const lx = lq[lo], ly = lq[lo + 1], lz = lq[lo + 2], lw = lq[lo + 3];
  wq[0] = q[3] * lx + q[0] * lw + q[1] * lz - q[2] * ly;
  wq[1] = q[3] * ly - q[0] * lz + q[1] * lw + q[2] * lx;
  wq[2] = q[3] * lz + q[0] * ly - q[1] * lx + q[2] * lw;
  wq[3] = q[3] * lw - q[0] * lx - q[1] * ly - q[2] * lz;
  quatToMat3(q, 0, m9, 0);
  const ox = C.comOffset[3 * c], oy = C.comOffset[3 * c + 1], oz = C.comOffset[3 * c + 2];
  wp[0] = px + m9[0] * ox + m9[1] * oy + m9[2] * oz;
  wp[1] = py + m9[3] * ox + m9[4] * oy + m9[5] * oz;
  wp[2] = pz + m9[6] * ox + m9[7] * oy + m9[8] * oz;
  quatToMat3(wq, 0, m9, 0);
  moving.setShape(w.shapes[C.shape[c]]);
  moving.setTransform(wp, 0, m9, 0);
}

/** Whether the body moves inward along the direction from the shape origin to the box core. */
function approachesBoxCore(): boolean {
  const m = other.m;
  // The GJK seed points from the moving origin to the box origin.
  const x = -seed[0], y = -seed[1], z = -seed[2];
  const px = m[0] * x + m[3] * y + m[6] * z;
  const py = m[1] * x + m[4] * y + m[7] * z;
  const pz = m[2] * x + m[5] * y + m[8] * z;
  const nx = clamp(px, -other.hx, other.hx) - px;
  const ny = clamp(py, -other.hy, other.hy) - py;
  const nz = clamp(pz, -other.hz, other.hz) - pz;
  const dx = S[5], dy = S[6], dz = S[7];
  const approach = nx * (m[0] * dx + m[3] * dy + m[6] * dz)
    + ny * (m[1] * dx + m[4] * dy + m[7] * dz)
    + nz * (m[2] * dx + m[5] * dy + m[8] * dz);
  return approach > S[3] * Math.sqrt(nx * nx + ny * ny + nz * nz);
}

/**
 * Conservative advancement of collider c (body b) against `other` from 0 to
 * S[0]; returns the first blocking fraction, or S[0].
 * S[4] is the largest distance of the collider's surface from the body's centre.
 */
function advance(w: World, b: number, c: number, plane: boolean): number {
  const limit = S[0], dp = S[1], rotationBound = S[2] * S[4], target = S[3];
  if (!(dp + rotationBound > 0)) return limit;
  let t = 0;
  for (let it = 0; it < 32; it++) {
    poseAt(w, b, c, t);
    let gap: number;
    if (plane) {
      const nx = other.triN[0], ny = other.triN[1], nz = other.triN[2];
      seed[0] = -nx; seed[1] = -ny; seed[2] = -nz;
      // Deepest point of the moving shape towards the plane.
      support(moving, seed, 0, wp, 0);
      gap = nx * wp[0] + ny * wp[1] + nz * wp[2] - moving.radius - other.hx;
    } else {
      seed[0] = other.p[0] - moving.p[0]; seed[1] = other.p[1] - moving.p[1]; seed[2] = other.p[2] - moving.p[2];
      gjk(moving, other, seed, 0, gr);
      gap = gr.distance - moving.radius - other.radius;
    }
    if (gap <= target) {
      if (it !== 0) return t;
      // The solver handles initial contacts. Only rewind when the body still
      // travels into the surface after the solve by more than the target gap.
      if (dp <= target) return limit;
      if (plane) {
        const n = other.triN;
        return -(S[5] * n[0] + S[6] * n[1] + S[7] * n[2]) > target ? 0 : limit;
      }
      if (gr.distance === 0) {
        // Overlapping cores have no GJK normal. Find the direction from the
        // moving shape's origin instead, if it is outside the other core.
        if (other.type === SHAPE_BOX) return approachesBoxCore() ? 0 : limit;
        point.p[0] = moving.p[0]; point.p[1] = moving.p[1]; point.p[2] = moving.p[2];
        gjk(point, other, seed, 0, gr);
        if (gr.distance === 0) return limit;
      }
      const n = gr.n;
      return S[5] * n[0] + S[6] * n[1] + S[7] * n[2] > target ? 0 : limit;
    }
    // A separating plane can only close by the translation along its normal and the maximum
    // rotational motion. Tangential translation does not reduce this gap.
    const n = plane ? other.triN : gr.n;
    const projected = S[5] * n[0] + S[6] * n[1] + S[7] * n[2];
    // The body turns about one fixed axis, so a point at distance r moves along n by at most
    // speed * r * |axis x n|: spinning parallel to the surface does not close the gap.
    const ax = S[8], ay = S[9], az = S[10];
    const cx = ay * n[2] - az * n[1], cy = az * n[0] - ax * n[2], cz = ax * n[1] - ay * n[0];
    const sine = ax === 0 && ay === 0 && az === 0 ? 1 : Math.min(1, Math.sqrt(cx * cx + cy * cy + cz * cz));
    const closing = (plane ? -projected : projected) + rotationBound * sine;
    if (!(closing > 0)) return limit;
    t += (gap - 0.5 * target) / closing;
    if (t >= limit) return limit;
  }
  // Out of iterations, typically because the rotation bound far exceeds the true closing speed.
  // Every advance keeps half the target gap by that bound, so stopping at t is safe and the full motion is not.
  return t;
}


export function continuousCollision(w: World): void {
  const B = w.bodies, C = w.colliders, cfg = w.config;
  const high = B.high;
  for (let b = 0; b < high; b++) {
    if (!B.live[b] || B.type[b] !== BODY_DYNAMIC || !(B.flags[b] & BF_CCD) || !(B.flags[b] & BF_AWAKE)) continue;
    const p0 = 3 * b, r0 = 4 * b;
    const dx = B.pos[p0] - B.prevPos[p0], dy = B.pos[p0 + 1] - B.prevPos[p0 + 1], dz = B.pos[p0 + 2] - B.prevPos[p0 + 2];
    const dp = Math.sqrt(dx * dx + dy * dy + dz * dz);
    let dot = B.prevRot[r0] * B.rot[r0] + B.prevRot[r0 + 1] * B.rot[r0 + 1] + B.prevRot[r0 + 2] * B.rot[r0 + 2] + B.prevRot[r0 + 3] * B.rot[r0 + 3];
    if (dot < 0) dot = -dot;
    dot = Math.min(1, dot);
    const dth = 2 * acos(dot);
    // Small motions are covered by the speculative margin.
    if (dp + dth * B.extent[b] < 0.5 * cfg.speculativeDistance) continue;
    // Nlerp rotates fastest at the midpoint. For unit endpoints, the squared chord length
    // there is (1 + dot) / 2, and the rotation speed is 2 * sqrt(1 - dot²) divided by it.
    S[0] = 1; S[1] = dp; S[2] = 4 * Math.sqrt((1 - dot) * (1 + dot)) / (1 + dot); S[3] = 0.25 * cfg.speculativeDistance;
    S[5] = dx; S[6] = dy; S[7] = dz;
    {
      // Axis of rot * conj(prevRot), after the sign flip poseAt applies.
      const sign = B.prevRot[r0] * B.rot[r0] + B.prevRot[r0 + 1] * B.rot[r0 + 1] + B.prevRot[r0 + 2] * B.rot[r0 + 2] + B.prevRot[r0 + 3] * B.rot[r0 + 3] < 0 ? -1 : 1;
      const px = sign * B.prevRot[r0], py = sign * B.prevRot[r0 + 1], pz = sign * B.prevRot[r0 + 2], pw = sign * B.prevRot[r0 + 3];
      const qx = B.rot[r0], qy = B.rot[r0 + 1], qz = B.rot[r0 + 2], qw = B.rot[r0 + 3];
      const rx = qw * -px + qx * pw + qy * -pz - qz * -py;
      const ry = qw * -py - qx * -pz + qy * pw + qz * -px;
      const rz = qw * -pz + qx * -py - qy * -px + qz * pw;
      const len = Math.sqrt(rx * rx + ry * ry + rz * rz);
      const k = len > 1e-9 ? 1 / len : 0;
      S[8] = rx * k; S[9] = ry * k; S[10] = rz * k;
    }
    for (let c = B.colliderHead[b]; c >= 0; c = C.next[c]) {
      if (C.flags[c] & CF_SENSOR) continue;
      const shape = w.shapes[C.shape[c]];
      if (!shape.isConvex) continue;
      const ox = C.comOffset[3 * c], oy = C.comOffset[3 * c + 1], oz = C.comOffset[3 * c + 2];
      const reach = Math.sqrt(ox * ox + oy * oy + oz * oz) + shape.boundingRadius;
      S[4] = reach;
      // Swept box: current box grown back along the motion and by the rotation sweep.
      const a = C.aabb, ao = 6 * c, grow = dth * reach;
      sweptBox[0] = Math.min(a[ao], a[ao] - dx) - grow; sweptBox[1] = Math.min(a[ao + 1], a[ao + 1] - dy) - grow; sweptBox[2] = Math.min(a[ao + 2], a[ao + 2] - dz) - grow;
      sweptBox[3] = Math.max(a[ao + 3], a[ao + 3] - dx) + grow; sweptBox[4] = Math.max(a[ao + 4], a[ao + 4] - dy) + grow; sweptBox[5] = Math.max(a[ao + 5], a[ao + 5] - dz) + grow;
      for (let ti = 0; ti < 2; ti++) {
        const tree = ti === 0 ? w.staticTree : w.movingTree;
        const n = tree.query(sweptBox[0], sweptBox[1], sweptBox[2], sweptBox[3], sweptBox[4], sweptBox[5], cand, 0);
        for (let i = 0; i < n; i++) {
          const d = tree.data[cand[i]];
          const db = C.body[d];
          if (db === b || (C.flags[d] & CF_SENSOR)) continue;
          if (ti === 1 && B.type[db] !== BODY_KINEMATIC) continue;
          const ds = w.shapes[C.shape[d]];
          if (ds.type === SHAPE_MESH || ds.type === SHAPE_HEIGHTFIELD) {
            const nt = collectTriangles(w, d, ds, sweptBox, tris);
            for (let k = 0; k < nt; k++) {
              triangleWorld(w, d, ds, tris[k], triV);
              other.setTriangle(triV, 0, 3, 6, 0);
              S[0] = advance(w, b, c, false);
            }
          } else {
            w.setProxy(other, d);
            S[0] = advance(w, b, c, ds.type === SHAPE_PLANE);
          }
        }
      }
    }
    if (S[0] < 1) {
      const t = S[0];
      // Move the body back to the time of impact; velocity stays.
      for (let k = 0; k < 3; k++) B.pos[p0 + k] = B.prevPos[p0 + k] + (B.pos[p0 + k] - B.prevPos[p0 + k]) * t;
      let ax = B.prevRot[r0], ay = B.prevRot[r0 + 1], az = B.prevRot[r0 + 2], aw = B.prevRot[r0 + 3];
      const bx = B.rot[r0], by = B.rot[r0 + 1], bz = B.rot[r0 + 2], bw = B.rot[r0 + 3];
      if (ax * bx + ay * by + az * bz + aw * bw < 0) { ax = -ax; ay = -ay; az = -az; aw = -aw; }
      B.rot[r0] = ax + (bx - ax) * t; B.rot[r0 + 1] = ay + (by - ay) * t; B.rot[r0 + 2] = az + (bz - az) * t; B.rot[r0 + 3] = aw + (bw - aw) * t;
      quatNormalize(B.rot, r0);
      w.syncBody(b);
    }
  }
}
