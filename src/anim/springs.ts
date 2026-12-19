// Spring bones: secondary motion for hair, beards, cloth strips and tails.
//
// Each chain joint owns one particle at the tail of its segment (the next
// chain joint, or a virtual tail past the last one). Particles live in world
// space, so moving or turning the character swings them. Per fixed substep
// (Verlet):
//   x' = x + (x − x_prev)·e^(−damping·h) + (stiffness·(target − x) + gravity)·h²
// where target = head + animated segment direction · length (the animation is
// the spring's rest shape), then sphere/capsule colliders push the particle
// out and the segment length is restored. The anchor and animated directions
// are interpolated across the substeps of a frame, so a 30 Hz frame with four
// substeps matches four 120 Hz frames. Rendering interpolates between the last
// two substeps. Finally each joint is rotated (shortest arc) so its segment
// points at its particle.

import { EngineError } from '../core/assert.ts';
import { jointIndex, type Skeleton } from './skeleton.ts';
import type { Pose } from './pose.ts';
import { chainPath, modelDirToWorld, modelToWorld, refreshPath, rotateJointModel, rotateVec, shortestArc, worldToModel } from './rig.ts';

export interface SpringColliderDesc {
  joint: string | number;
  /** Sphere centre (capsule start) as a model-space offset from the joint in the rest pose. */
  offset?: readonly number[];
  /** Capsule end as a model-space offset from the joint in the rest pose; absent = sphere. */
  end?: readonly number[];
  radius: number;
}

export interface SpringChainDesc {
  /** Root → tip; each joint swings the segment from itself to the next one (the last: a virtual tail). */
  joints: readonly (string | number)[];
  /** Length of the virtual tail past the last joint (default: the previous segment's length, or 0.1 m). */
  tailLength?: number;
  /** Pull towards the animated shape, 1/s² (default 80). */
  stiffness?: number;
  /** Velocity decay rate, 1/s (default 5). */
  damping?: number;
  /** World-space gravity, m/s² (default [0, −9.81, 0]). */
  gravity?: readonly number[];
  /** Particle radius for collisions (default 0.02 m). */
  radius?: number;
  colliders?: readonly SpringColliderDesc[];
  /** Fixed substep in seconds (default 1/120) and the most substeps per update (default 8). */
  substep?: number;
  maxSubsteps?: number;
  /** Blend with the animated pose, 0..1 (default 1). */
  weight?: number;
}

export interface SpringChain {
  readonly joints: Int32Array;
  readonly count: number;
  /** Per joint: segment tail in the joint's local frame, and segment length. */
  readonly tailLocal: Float64Array;
  readonly length: Float64Array;
  /** Per joint, joints from it down to the next chain joint (the last: itself). */
  readonly paths: readonly Int32Array[];
  readonly colliderJoint: Int32Array;
  /** Per collider: start and end in the joint's local frame (6), radius. */
  readonly colliderLocal: Float64Array;
  readonly colliderRadius: Float64Array;
  readonly colliderCapsule: Uint8Array;
  stiffness: number;
  damping: number;
  readonly gravity: Float64Array;
  radius: number;
  substep: number;
  maxSubsteps: number;
  weight: number;
  enabled: boolean;
  /** Seconds to advance on the next step (the world sets it every update). */
  dt: number;
  // Simulation state (world space).
  /** @internal Previous instance origin and signed scale for resizing the Verlet history. */
  readonly previousInstance: Float32Array;
  readonly pos: Float64Array;
  readonly prev: Float64Array;
  /** Animated anchor and directions at the end of the previous update, and now. */
  readonly anchor0: Float64Array;
  readonly anchor1: Float64Array;
  readonly dir0: Float64Array;
  readonly dir1: Float64Array;
  /** World-space colliders for this update: start, end per collider. */
  readonly colliderWorld: Float64Array;
  accumulator: number;
  initialized: boolean;
  /** Substeps run so far (diagnostics). */
  steps: number;
}

function localOffset(skel: Skeleton, j: number, v: readonly number[] | undefined, out: Float64Array, o: number): void {
  const m = skel.restModel, mo = j * 12;
  const scale = Math.sqrt(m[mo] * m[mo] + m[mo + 4] * m[mo + 4] + m[mo + 8] * m[mo + 8]) || 1;
  const q = new Float64Array([-skel.restModelR[j * 4], -skel.restModelR[j * 4 + 1], -skel.restModelR[j * 4 + 2], skel.restModelR[j * 4 + 3]]);
  rotateVec(q, 0, [v ? v[0] / scale : 0, v ? v[1] / scale : 0, v ? v[2] / scale : 0], 0, out, o);
}

export function createSpringChain(skel: Skeleton, desc: SpringChainDesc): SpringChain {
  const joints = Int32Array.from(desc.joints.map((j) => jointIndex(skel, j)));
  const n = joints.length;
  if (n === 0) throw new EngineError('spring chain: no joints');
  const m = skel.restModel;
  const pos = (j: number, a: number): number => m[j * 12 + 3 + a * 4];
  const tailLocal = new Float64Array(3 * n), length = new Float64Array(n);
  const paths: Int32Array[] = [];
  for (let i = 0; i < n; i++) {
    const j = joints[i];
    let tx: number, ty: number, tz: number;
    if (i < n - 1) {
      const k = joints[i + 1];
      paths.push(chainPath(skel, j, k));
      tx = pos(k, 0); ty = pos(k, 1); tz = pos(k, 2);
    } else {
      paths.push(Int32Array.of(j));
      // Virtual tail: continue the incoming direction (previous chain joint or parent → this joint).
      const from = i > 0 ? joints[i - 1] : skel.parents[j];
      let dx = 0, dy = 1, dz = 0, prevLen = 0.1;
      if (from >= 0) {
        dx = pos(j, 0) - pos(from, 0); dy = pos(j, 1) - pos(from, 1); dz = pos(j, 2) - pos(from, 2);
        prevLen = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (prevLen > 1e-9) { dx /= prevLen; dy /= prevLen; dz /= prevLen; } else { dx = 0; dy = 1; dz = 0; prevLen = 0.1; }
      }
      const len = desc.tailLength ?? prevLen;
      tx = pos(j, 0) + dx * len; ty = pos(j, 1) + dy * len; tz = pos(j, 2) + dz * len;
    }
    // Tail into the joint's rest frame.
    localOffset(skel, j, [tx - pos(j, 0), ty - pos(j, 1), tz - pos(j, 2)], tailLocal, i * 3);
    length[i] = Math.sqrt((tx - pos(j, 0)) ** 2 + (ty - pos(j, 1)) ** 2 + (tz - pos(j, 2)) ** 2);
    if (!(length[i] > 1e-6)) throw new EngineError(`spring chain: segment at '${skel.names[j]}' has zero length`);
  }
  const cols = desc.colliders ?? [];
  const colliderJoint = Int32Array.from(cols.map((c) => jointIndex(skel, c.joint)));
  const colliderLocal = new Float64Array(6 * cols.length);
  cols.forEach((c, i) => {
    localOffset(skel, colliderJoint[i], c.offset, colliderLocal, i * 6);
    localOffset(skel, colliderJoint[i], c.end ?? c.offset, colliderLocal, i * 6 + 3);
  });
  const g = desc.gravity ?? [0, -9.81, 0];
  return {
    joints, count: n, tailLocal, length, paths,
    colliderJoint, colliderLocal, colliderRadius: Float64Array.from(cols.map((c) => c.radius)),
    colliderCapsule: Uint8Array.from(cols.map((c) => (c.end ? 1 : 0))),
    stiffness: desc.stiffness ?? 80, damping: desc.damping ?? 5, gravity: Float64Array.from([g[0], g[1], g[2]]),
    radius: desc.radius ?? 0.02, substep: desc.substep ?? 1 / 120, maxSubsteps: desc.maxSubsteps ?? 8,
    weight: desc.weight ?? 1, enabled: true, dt: 1 / 60,
    previousInstance: new Float32Array(4),
    pos: new Float64Array(3 * n), prev: new Float64Array(3 * n),
    anchor0: new Float64Array(3), anchor1: new Float64Array(3), dir0: new Float64Array(3 * n), dir1: new Float64Array(3 * n),
    colliderWorld: new Float64Array(6 * cols.length),
    accumulator: 0, initialized: false, steps: 0,
  };
}

/** Puts every particle back on the animated pose (after a teleport). */
export function resetSpringChain(sc: SpringChain): void {
  sc.initialized = false;
  sc.accumulator = 0;
}

const w = new Float64Array(16);

/** Animated anchor (world) and per-segment world directions into anchor1 / dir1. */
function captureAnimated(sc: SpringChain, model: Float64Array, world: Float32Array): void {
  for (let i = 0; i < sc.count; i++) {
    const o = sc.joints[i] * 12, t = i * 3;
    const lx = sc.tailLocal[t], ly = sc.tailLocal[t + 1], lz = sc.tailLocal[t + 2];
    // Tail offset in model space (rows · local), then to world.
    w[4] = model[o] * lx + model[o + 1] * ly + model[o + 2] * lz;
    w[5] = model[o + 4] * lx + model[o + 5] * ly + model[o + 6] * lz;
    w[6] = model[o + 8] * lx + model[o + 9] * ly + model[o + 10] * lz;
    modelDirToWorld(world, w, 4, w, 0);
    const l = Math.sqrt(w[0] * w[0] + w[1] * w[1] + w[2] * w[2]);
    const il = l > 0 ? (world[3] < 0 ? -1 : 1) / l : 0;
    sc.dir1[t] = w[0] * il; sc.dir1[t + 1] = w[1] * il; sc.dir1[t + 2] = w[2] * il;
    if (i === 0) {
      w[4] = model[o + 3]; w[5] = model[o + 7]; w[6] = model[o + 11];
      modelToWorld(world, w, 4, sc.anchor1, 0);
    }
  }
  for (let c = 0; c < sc.colliderJoint.length; c++) {
    const o = sc.colliderJoint[c] * 12;
    for (let e = 0; e < 2; e++) {
      const lo = c * 6 + e * 3;
      const lx = sc.colliderLocal[lo], ly = sc.colliderLocal[lo + 1], lz = sc.colliderLocal[lo + 2];
      w[4] = model[o + 3] + model[o] * lx + model[o + 1] * ly + model[o + 2] * lz;
      w[5] = model[o + 7] + model[o + 4] * lx + model[o + 5] * ly + model[o + 6] * lz;
      w[6] = model[o + 11] + model[o + 8] * lx + model[o + 9] * ly + model[o + 10] * lz;
      modelToWorld(world, w, 4, sc.colliderWorld, lo);
    }
  }
}

function collide(sc: SpringChain, i: number, world: Float32Array): void {
  const p = sc.pos, o = i * 3;
  for (let c = 0; c < sc.colliderJoint.length; c++) {
    const cw = sc.colliderWorld, co = c * 6;
    let cx = cw[co], cy = cw[co + 1], cz = cw[co + 2];
    if (sc.colliderCapsule[c]) {
      const ex = cw[co + 3] - cx, ey = cw[co + 4] - cy, ez = cw[co + 5] - cz;
      const ll = ex * ex + ey * ey + ez * ez;
      let t = ll > 0 ? ((p[o] - cx) * ex + (p[o + 1] - cy) * ey + (p[o + 2] - cz) * ez) / ll : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      cx += ex * t; cy += ey * t; cz += ez * t;
    }
    const r = (sc.colliderRadius[c] + sc.radius) * Math.abs(world[3]);
    const dx = p[o] - cx, dy = p[o + 1] - cy, dz = p[o + 2] - cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= r * r) continue;
    const d = Math.sqrt(d2);
    if (d > 1e-9) { p[o] = cx + (dx / d) * r; p[o + 1] = cy + (dy / d) * r; p[o + 2] = cz + (dz / d) * r; }
    else { p[o + 1] = cy + r; }
  }
}

/** Advances the simulation by sc.dt (fixed substeps) from the animated pose in `model`. */
export function stepSpringChain(sc: SpringChain, model: Float64Array, world: Float32Array): void {
  const dt = sc.dt, scale = Math.abs(world[3]);
  captureAnimated(sc, model, world);
  const n = sc.count, p = sc.pos, q = sc.prev;
  const last = sc.previousInstance;
  if (sc.initialized && last[3] !== world[3]) {
    // Scale both samples about the old instance origin. Translation and
    // rotation still move the anchor relative to the simulated particles.
    if (last[3] * world[3] > 0) {
      const ratio = world[3] / last[3];
      for (let axis = 0; axis < 3; axis++) {
        const origin = last[axis];
        sc.anchor0[axis] = origin + (sc.anchor0[axis] - origin) * ratio;
        for (let i = axis; i < p.length; i += 3) {
          p[i] = origin + (p[i] - origin) * ratio;
          q[i] = origin + (q[i] - origin) * ratio;
        }
      }
    } else sc.initialized = false; // Collapsed or reflected through zero.
  }
  for (let i = 0; i < 4; i++) last[i] = world[i];
  if (!sc.initialized) {
    // Particles on the animated pose, at rest.
    let hx = sc.anchor1[0], hy = sc.anchor1[1], hz = sc.anchor1[2];
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const length = sc.length[i] * scale;
      p[o] = hx + sc.dir1[o] * length; p[o + 1] = hy + sc.dir1[o + 1] * length; p[o + 2] = hz + sc.dir1[o + 2] * length;
      q[o] = p[o]; q[o + 1] = p[o + 1]; q[o + 2] = p[o + 2];
      hx = p[o]; hy = p[o + 1]; hz = p[o + 2];
    }
    sc.anchor0.set(sc.anchor1);
    sc.dir0.set(sc.dir1);
    sc.initialized = true;
    sc.accumulator = 0;
    return;
  }
  const h = sc.substep;
  // Explicit spring: stable while k·h² stays well below 1.
  let k = sc.stiffness;
  if (k * h * h > 0.8) k = 0.8 / (h * h);
  const decay = Math.exp(-sc.damping * h);
  const gx = sc.gravity[0] * h * h, gy = sc.gravity[1] * h * h, gz = sc.gravity[2] * h * h;
  sc.accumulator += dt;
  let steps = Math.floor(sc.accumulator / h + 1e-9);
  if (steps > sc.maxSubsteps) { steps = sc.maxSubsteps; sc.accumulator = steps * h; }
  for (let s = 0; s < steps; s++) {
    // Where this substep ends inside the frame interval [now − dt, now].
    let u = dt > 0 ? 1 - (sc.accumulator - (s + 1) * h) / dt : 1;
    u = u < 0 ? 0 : u > 1 ? 1 : u;
    let hx = sc.anchor0[0] + (sc.anchor1[0] - sc.anchor0[0]) * u;
    let hy = sc.anchor0[1] + (sc.anchor1[1] - sc.anchor0[1]) * u;
    let hz = sc.anchor0[2] + (sc.anchor1[2] - sc.anchor0[2]) * u;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      let dx = sc.dir0[o] + (sc.dir1[o] - sc.dir0[o]) * u;
      let dy = sc.dir0[o + 1] + (sc.dir1[o + 1] - sc.dir0[o + 1]) * u;
      let dz = sc.dir0[o + 2] + (sc.dir1[o + 2] - sc.dir0[o + 2]) * u;
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dl > 1e-9) { dx /= dl; dy /= dl; dz /= dl; }
      const L = sc.length[i] * scale;
      const x = p[o], y = p[o + 1], z = p[o + 2];
      const kh = k * h * h;
      let nx = x + (x - q[o]) * decay + (hx + dx * L - x) * kh + gx;
      let ny = y + (y - q[o + 1]) * decay + (hy + dy * L - y) * kh + gy;
      let nz = z + (z - q[o + 2]) * decay + (hz + dz * L - z) * kh + gz;
      q[o] = x; q[o + 1] = y; q[o + 2] = z;
      p[o] = nx; p[o + 1] = ny; p[o + 2] = nz;
      collide(sc, i, world);
      // Segment length.
      nx = p[o] - hx; ny = p[o + 1] - hy; nz = p[o + 2] - hz;
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (nl > 1e-9) { p[o] = hx + (nx / nl) * L; p[o + 1] = hy + (ny / nl) * L; p[o + 2] = hz + (nz / nl) * L; }
      else { p[o] = hx + dx * L; p[o + 1] = hy + dy * L; p[o + 2] = hz + dz * L; }
      hx = p[o]; hy = p[o + 1]; hz = p[o + 2];
    }
    sc.steps++;
  }
  sc.accumulator -= steps * h;
  sc.anchor0.set(sc.anchor1);
  sc.dir0.set(sc.dir1);
}

/**
 * Rotates the chain joints so each segment points at its particle
 * (interpolated between the last two substeps). `model` must be current for
 * the chain; chain model matrices are refreshed.
 */
export function applySpringChain(skel: Skeleton, pose: Pose, model: Float64Array, sc: SpringChain, world: Float32Array): void {
  if (!sc.enabled || !(sc.weight > 0) || !sc.initialized) return;
  const alpha = sc.accumulator / sc.substep;
  for (let i = 0; i < sc.count; i++) {
    const j = sc.joints[i], o = j * 12, t = i * 3;
    const lx = sc.tailLocal[t], ly = sc.tailLocal[t + 1], lz = sc.tailLocal[t + 2];
    const cx = model[o] * lx + model[o + 1] * ly + model[o + 2] * lz;
    const cy = model[o + 4] * lx + model[o + 5] * ly + model[o + 6] * lz;
    const cz = model[o + 8] * lx + model[o + 9] * ly + model[o + 10] * lz;
    w[8] = sc.prev[t] + (sc.pos[t] - sc.prev[t]) * alpha;
    w[9] = sc.prev[t + 1] + (sc.pos[t + 1] - sc.prev[t + 1]) * alpha;
    w[10] = sc.prev[t + 2] + (sc.pos[t + 2] - sc.prev[t + 2]) * alpha;
    worldToModel(world, w, 8, w, 0);
    w[0] -= model[o + 3]; w[1] -= model[o + 7]; w[2] -= model[o + 11];
    w[12] = cx; w[13] = cy; w[14] = cz;
    shortestArc(w, 12, w, 0, w, 4);
    if (sc.weight < 1) {
      // nlerp(identity, q, weight)
      let x = w[4] * sc.weight, y = w[5] * sc.weight, z = w[6] * sc.weight, ww = 1 - sc.weight + w[7] * sc.weight;
      const il = 1 / Math.sqrt(x * x + y * y + z * z + ww * ww);
      x *= il; y *= il; z *= il; ww *= il;
      w[4] = x; w[5] = y; w[6] = z; w[7] = ww;
    }
    rotateJointModel(skel, pose, model, j, w, 4);
    refreshPath(skel, pose, model, sc.paths[i]);
  }
}
