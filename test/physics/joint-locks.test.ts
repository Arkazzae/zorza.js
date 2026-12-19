// Joints on bodies with locked axes. Locks zero rows of a body's inverse mass
// and inertia, so the joint blocks become singular (a planar body gives an
// exactly zero row, a body that cannot translate held off its centre gives
// rank 2 with no zero row); the rows the bodies can satisfy must still hold.
import { test } from 'node:test';
import { createJoint, type Joint } from '../../src/physics/joints.ts';
import assert from 'node:assert/strict';
import { World, H as handles, S, obj, run, pos, rot, slot } from './helpers.ts';
import { LOCK_RX, LOCK_RY, LOCK_RZ, LOCK_TX, LOCK_TY, LOCK_TZ } from '../../src/physics/store.ts';

type JointKind = 'fixed' | 'ball' | 'hinge' | 'slider' | 'distance' | 'spring' | 'cone';
const KINDS: JointKind[] = ['fixed', 'ball', 'hinge', 'slider', 'distance', 'spring', 'cone'];
const H = Math.SQRT1_2;

interface LockSet { name: string; planar?: 'xy' | 'xz' | 'yz'; locks: number }
const LOCK_SETS: LockSet[] = [
  { name: 'none', locks: 0 },
  { name: 'planar xy', planar: 'xy', locks: 0 },
  { name: 'planar xz', planar: 'xz', locks: 0 },
  { name: 'planar yz', planar: 'yz', locks: 0 },
  { name: 'TZ', locks: LOCK_TZ },
  { name: 'RX|RY', locks: LOCK_RX | LOCK_RY },
  { name: 'RX|RY|RZ', locks: LOCK_RX | LOCK_RY | LOCK_RZ },
  { name: 'TX|TY|TZ, anchor off centre', locks: LOCK_TX | LOCK_TY | LOCK_TZ },
];

/** Rotates v by unit quaternion q. */
function qrot(q: number[], v: number[]): number[] {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
}

/** Rotation angle of q1 relative to q0. */
function angleBetween(q0: number[], q1: number[]): number {
  const d = Math.abs(q0[0] * q1[0] + q0[1] * q1[1] + q0[2] * q1[2] + q0[3] * q1[3]);
  return 2 * Math.acos(Math.min(1, d));
}

/** conj(a)·b: b's rotation in a's frame. */
function relRot(a: number[], b: number[]): number[] {
  const [ax, ay, az, aw] = [-a[0], -a[1], -a[2], a[3]];
  const [bx, by, bz, bw] = b;
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}

function anchorGap(w: World, j: Joint): number {
  const a = [0, 0, 0, 0, 0, 0];
  j.anchors(a);
  return Math.hypot(a[3] - a[0], a[4] - a[1], a[5] - a[2]);
}

interface Errors {
  /** Point joints: anchor gap; slider: B's anchor off the axis line; distance, spring: length change (m). */
  linear: number;
  /** Fixed, slider: relative rotation; hinge: tilt of B's copy of the axis; cone: swing past the cone (rad). */
  angular: number;
  /** How far B travelled and turned, to show the scene is not at rest. */
  moved: number;
  turned: number;
}

/**
 * A static pivot and a dynamic box joined by `kind`, the box locked by `set`,
 * gravity in the plane the box may move in; worst errors over `steps` steps.
 */
function lockedJoint(kind: JointKind, set: LockSet, steps = 240): Errors {
  let gravity = [0, -9.81, 0], pivot = [0, 2, 0], at = [1, 2, 0], normal = [0, 0, 1], slide = [H, -H, 0];
  if (set.planar === 'xz') { gravity = [0, 0, -9.81]; pivot = [0, 0, 2]; at = [1, 0, 2]; normal = [0, 1, 0]; slide = [H, 0, -H]; }
  else if (set.planar === 'yz') { at = [0, 2, 1]; normal = [1, 0, 0]; slide = [0, -H, H]; }
  // A body that cannot translate turns about its centre: hold it at an anchor
  // off every world axis through the centre, so its point block has no zero row.
  else if (set.locks === (LOCK_TX | LOCK_TY | LOCK_TZ)) pivot = [0.4, 2.5, 0.35];
  const w = new World({ enableSleep: false, gravity });
  const a = w._createBody({ type: 'static', shape: S.sphereShape(0.05), position: pivot });
  const b = w._createBody({ shape: S.boxShape(0.3, 0.2, 0.25), position: at, planar: set.planar, locks: set.locks, angularVelocity: [0.7, -0.4, 0.9] });
  let j: Joint;
  // Distance and spring rows act at a point off B's centre, so that turning B moves it.
  if (kind === 'distance' || kind === 'spring') j = createJoint(w, { type: kind, bodyA: obj(w, a), bodyB: obj(w, b), anchorA: pivot, anchorB: [at[0] + 0.1, at[1] + 0.05, at[2] + 0.08], hertz: kind === 'spring' ? 2 : undefined });
  else if (kind === 'slider') j = createJoint(w, { type: kind, bodyA: obj(w, a), bodyB: obj(w, b), anchor: at, axis: slide });
  else if (kind === 'hinge') j = createJoint(w, { type: kind, bodyA: obj(w, a), bodyB: obj(w, b), anchor: pivot, axis: normal });
  else if (kind === 'cone') j = createJoint(w, { type: kind, bodyA: obj(w, a), bodyB: obj(w, b), anchor: pivot, axis: [at[0] - pivot[0], at[1] - pivot[1], at[2] - pivot[2]], coneAngle: 0.5 });
  else j = createJoint(w, { type: kind, bodyA: obj(w, a), bodyB: obj(w, b), anchor: pivot });
  const q0 = rot(w, b), p0 = pos(w, b);
  const a0 = [0, 0, 0, 0, 0, 0];
  j.anchors(a0);
  const length0 = j.value;
  const coneAxis = [at[0] - pivot[0], at[1] - pivot[1], at[2] - pivot[2]];
  const cl = Math.hypot(coneAxis[0], coneAxis[1], coneAxis[2]);
  const e: Errors = { linear: 0, angular: 0, moved: 0, turned: 0 };
  const an = [0, 0, 0, 0, 0, 0];
  run(w, steps, () => {
    const q = rot(w, b), p = pos(w, b);
    j.anchors(an);
    for (const x of [...q, ...p, ...an]) assert.ok(Number.isFinite(x), `${kind} on ${set.name}: non-finite state`);
    e.moved = Math.max(e.moved, Math.hypot(p[0] - p0[0], p[1] - p0[1], p[2] - p0[2]));
    e.turned = Math.max(e.turned, angleBetween(q0, q));
    if (kind === 'distance' || kind === 'spring') e.linear = Math.max(e.linear, Math.abs(j.value - length0));
    else if (kind === 'slider') {
      const d = [an[3] - a0[0], an[4] - a0[1], an[5] - a0[2]];
      const t = d[0] * slide[0] + d[1] * slide[1] + d[2] * slide[2];
      e.linear = Math.max(e.linear, Math.hypot(d[0] - t * slide[0], d[1] - t * slide[1], d[2] - t * slide[2]));
      e.angular = Math.max(e.angular, angleBetween(q0, q));
    } else {
      e.linear = Math.max(e.linear, Math.hypot(an[3] - an[0], an[4] - an[1], an[5] - an[2]));
      if (kind === 'fixed') e.angular = Math.max(e.angular, angleBetween(q0, q));
      else if (kind === 'hinge') {
        const now = qrot(q, qrot([-q0[0], -q0[1], -q0[2], q0[3]], normal));
        e.angular = Math.max(e.angular, Math.acos(Math.min(1, now[0] * normal[0] + now[1] * normal[1] + now[2] * normal[2])));
      } else if (kind === 'cone') {
        const u = [coneAxis[0] / cl, coneAxis[1] / cl, coneAxis[2] / cl];
        const now = qrot(q, qrot([-q0[0], -q0[1], -q0[2], q0[3]], u));
        e.angular = Math.max(e.angular, Math.acos(Math.min(1, now[0] * u[0] + now[1] * u[1] + now[2] * u[2])) - 0.5);
      }
    }
  });
  return e;
}

// Worst errors with no locks: anchor gap 1.3e-3 m and turn 2.6e-3 rad for the
// fixed cantilever, 3.6e-4 m and 0.04 rad past the cone for the cone, below
// 1e-5 m elsewhere; the spring stretches 0.16 m under the load.
const LINEAR_LIMIT: Record<JointKind, number> = { fixed: 5e-3, ball: 1e-4, hinge: 1e-4, slider: 1e-6, distance: 1e-4, spring: 0.3, cone: 2e-3 };
const ANGULAR_LIMIT: Record<JointKind, number> = { fixed: 1e-2, ball: 0, hinge: 1e-6, slider: 1e-6, distance: 0, spring: 0, cone: 0.1 };

for (const set of LOCK_SETS) {
  test(`every joint type holds on a dynamic body with locks: ${set.name}`, () => {
    for (const kind of KINDS) {
      const e = lockedJoint(kind, set);
      const what = `${kind} on ${set.name}`;
      assert.ok(e.linear <= LINEAR_LIMIT[kind], `${what}: linear error ${e.linear}`);
      if (ANGULAR_LIMIT[kind] > 0) assert.ok(e.angular <= ANGULAR_LIMIT[kind], `${what}: angular error ${e.angular}`);
      // The scene must be in motion where the locks and the joint allow it.
      const free = set.locks === (LOCK_TX | LOCK_TY | LOCK_TZ) ? kind !== 'fixed' && kind !== 'slider' && kind !== 'hinge'
        : set.locks === (LOCK_RX | LOCK_RY | LOCK_RZ) ? kind === 'slider' || kind === 'distance' || kind === 'spring'
          : kind !== 'fixed';
      if (free) assert.ok(e.moved > 0.05 || e.turned > 0.05, `${what}: did not move (${e.moved} m, ${e.turned} rad)`);
    }
  });
}

test('a body that cannot translate, held off its centre, keeps only the spin about its arm', () => {
  // Its point block is [r]× I⁻¹ [r]×ᵀ: rank 2, null along the arm r, no zero row.
  const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
  const arm = [-0.6, 0.5, 0.35];
  const pivot = w._createBody({ type: 'static', shape: S.sphereShape(0.05), position: [1 + arm[0], 2 + arm[1], arm[2]] });
  // Without the gyroscopic term, which turns ω after the solve, the spin about the arm is exact.
  const b = w._createBody({ shape: S.boxShape(0.3, 0.2, 0.25), position: [1, 2, 0], locks: LOCK_TX | LOCK_TY | LOCK_TZ, angularVelocity: [1, 2, 3], gyroscopic: false });
  const j = createJoint(w, { type: 'ball', bodyA: obj(w, pivot), bodyB: obj(w, b), anchor: [1 + arm[0], 2 + arm[1], arm[2]] });
  const v = w.bodies.vel, o = 6 * slot(w, b), I = w.bodies.inertia;
  const l = Math.hypot(arm[0], arm[1], arm[2]);
  let gap = 0, force = 0;
  run(w, 120, step => {
    gap = Math.max(gap, anchorGap(w, j));
    // The first impulse cancels the spin across the arm. With no axial impulse,
    // |r × J| = |r| |J| equals the change in angular momentum of the box.
    let expected = 0;
    if (step === 0) {
      const dL = Math.hypot(I[o] * (v[o + 3] - 1), I[o + 1] * (v[o + 4] - 2), I[o + 2] * (v[o + 5] - 3));
      expected = dL / l * w.config.substeps / w.config.timestep;
    }
    force = Math.max(force, Math.abs(j.force - expected));
  });
  assert.ok(gap < 1e-6, `anchor gap ${gap}`);
  const along = (v[o + 3] * arm[0] + v[o + 4] * arm[1] + v[o + 5] * arm[2]) / l;
  const across = Math.hypot(v[o + 3] - along * arm[0] / l, v[o + 4] - along * arm[1] / l, v[o + 5] - along * arm[2] / l);
  assert.ok(Math.abs(along) > 1, `spin about the arm lost: ${along} rad/s`);
  assert.ok(across < 1e-9, `spin across the arm ${across} rad/s`);
  // An impulse along the arm moves nothing; it must not pile up in the reported force either.
  assert.ok(force < 1e-6, `joint force ${force} N`);
});

test('two dynamic bodies with different lock sets stay joined', () => {
  const pairs: [string, { planar?: 'xy'; locks?: number }, { planar?: 'xy'; locks?: number }][] = [
    ['planar xy to free', { planar: 'xy' }, {}],
    ['free to planar xy', {}, { planar: 'xy' }],
    ['planar xy to TZ', { planar: 'xy' }, { locks: LOCK_TZ }],
    ['RX|RY to planar xy', { locks: LOCK_RX | LOCK_RY }, { planar: 'xy' }],
    ['planar xy to planar xy', { planar: 'xy' }, { planar: 'xy' }],
    ['RX|RY|RZ to TX|TY|TZ', { locks: LOCK_RX | LOCK_RY | LOCK_RZ }, { locks: LOCK_TX | LOCK_TY | LOCK_TZ }],
  ];
  for (const [name, la, lb] of pairs) {
    for (const kind of KINDS) {
      // Static pivot, A hanging from it on a ball joint (a distance joint when
      // A cannot rotate), B joined to A by `kind` at A's far end.
      const w = new World({ enableSleep: false });
      const pivot = w._createBody({ type: 'static', shape: S.sphereShape(0.05), position: [0, 3, 0] });
      const a = w._createBody({ shape: S.boxShape(1, 0.1, 0.1), position: [0.5, 3, 0], ...la, angularVelocity: [0.3, -0.2, 0.5] });
      const b = w._createBody({ shape: S.boxShape(1, 0.1, 0.1), position: [1.5, 3, 0], ...lb, angularVelocity: [-0.4, 0.6, 0.2] });
      const aTurns = !((la.locks ?? 0) & LOCK_RZ);
      createJoint(w, aTurns ? { type: 'ball', bodyA: obj(w, pivot), bodyB: obj(w, a), anchor: [0, 3, 0] } : { type: 'distance', bodyA: obj(w, pivot), bodyB: obj(w, a), anchorA: [0, 3, 0], anchorB: [0.5, 3, 0] });
      const point = kind !== 'slider' && kind !== 'distance' && kind !== 'spring';
      const j = createJoint(w, point ? { type: kind, bodyA: obj(w, a), bodyB: obj(w, b), anchor: [1, 3, 0], axis: [0, 0, 1] }
        : kind === 'slider' ? { type: kind, bodyA: obj(w, a), bodyB: obj(w, b), anchor: [1.5, 3, 0], axis: [1, 0, 0] }
          : { type: kind, bodyA: obj(w, a), bodyB: obj(w, b), anchorA: [1, 3, 0], anchorB: [1.5, 3, 0], hertz: kind === 'spring' ? 3 : undefined });
      const rel0 = relRot(rot(w, a), rot(w, b));
      const length0 = j.value;
      let lin = 0, ang = 0;
      run(w, 240, () => {
        const ra = rot(w, a), rb = rot(w, b);
        for (const x of [...ra, ...rb, ...pos(w, a), ...pos(w, b)]) assert.ok(Number.isFinite(x), `${kind}, ${name}: non-finite state`);
        if (point) lin = Math.max(lin, anchorGap(w, j));
        else if (kind === 'distance') lin = Math.max(lin, Math.abs(j.value - length0));
        if (kind === 'fixed' || kind === 'slider') ang = Math.max(ang, angleBetween(rel0, relRot(ra, rb)));
      });
      assert.ok(lin < (kind === 'fixed' ? 1e-2 : 2e-3), `${kind}, ${name}: linear error ${lin}`);
      assert.ok(ang < 2e-2, `${kind}, ${name}: relative rotation ${ang} rad`);
    }
  }
});

test('a hinge whose axis lies in the plane of a planar body holds the rotation the plane allows', () => {
  // The hinge allows turning about an in-plane axis, the plane only about its
  // normal: one of the two angular rows is solvable (the normal), the other
  // is locked. The body may not turn at all. With an axis out of the plane
  // but off its normal, both rows reach the normal: a rank-1 pair.
  for (const axis of [[1, 0, 0], [0, 1, 0], [H, H, 0], [0, H, H], [0.48, 0.6, 0.64]]) {
    const w = new World({ enableSleep: false });
    const pivot = w._createBody({ type: 'static', shape: S.sphereShape(0.05), position: [0, 2, 0] });
    const b = w._createBody({ shape: S.boxShape(0.3, 0.2, 0.25), position: [0.8, 2, 0], planar: 'xy', angularVelocity: [0, 0, 2] });
    const j = createJoint(w, { type: 'hinge', bodyA: obj(w, pivot), bodyB: obj(w, b), anchor: [0, 2, 0], axis });
    const q0 = rot(w, b);
    let gap = 0, turned = 0;
    run(w, 240, () => { gap = Math.max(gap, anchorGap(w, j)); turned = Math.max(turned, angleBetween(q0, rot(w, b))); });
    // The body hangs rigidly 0.8 m from the pivot: it sags like the fixed cantilever above.
    assert.ok(gap < 5e-3, `axis ${axis}: anchor gap ${gap}`);
    assert.ok(turned < 1e-2, `axis ${axis}: turned ${turned} rad`);
  }
});

test('a hinge keeps turning freely on a body whose other rotations are locked', () => {
  // Rounding tilts the hinge frame's rows a hair off the locked axes; those
  // near-empty rows must not be solved, or they stop the hinge's own rotation.
  const cases: [string, number, 'xy' | 'xz' | 'yz' | undefined, number[]][] = [
    ['RX, axis y', LOCK_RX, undefined, [0, 1, 0]],
    ['RX, axis z', LOCK_RX, undefined, [0, 0, 1]],
    ['RZ, axis (1, 1, 0)/√2', LOCK_RZ, undefined, [H, H, 0]],
    ['planar xy, axis z', 0, 'xy', [0, 0, 1]],
    ['planar xz, axis y', 0, 'xz', [0, 1, 0]],
    ['planar yz, axis x', 0, 'yz', [1, 0, 0]],
  ];
  for (const [name, locks, planar, axis] of cases) {
    const w = new World({ enableSleep: false, gravity: [0, 0, 0] });
    const post = w._createBody({ type: 'static', shape: S.sphereShape(0.05), position: [3, 0, 0] });
    const b = w._createBody({ shape: S.boxShape(0.5, 0.4, 0.3), locks, planar, angularVelocity: [2 * axis[0], 2 * axis[1], 2 * axis[2]] });
    const j = createJoint(w, { type: 'hinge', bodyA: obj(w, post), bodyB: obj(w, b), anchor: [0, 0, 0], axis });
    run(w, 120);
    const v = w.bodies.vel, o = 6 * slot(w, b);
    const spin = v[o + 3] * axis[0] + v[o + 4] * axis[1] + v[o + 5] * axis[2];
    assert.ok(Math.abs(spin - 2) < 1e-6, `${name}: spin ${spin} rad/s, expected 2`);
    assert.ok(anchorGap(w, j) < 1e-6, `${name}: anchor gap ${anchorGap(w, j)}`);
  }
});

test('rotation locks preserve the inertia about each free world axis', () => {
  // A 12 kg box with principal moments (2, 10, 10). At 45° about Z its
  // world tensor has Iyy = 6 and Ixy = -4. With X locked, 6 N·m·s about
  // Y must give 1 rad/s. Clearing X after inversion gives 1.8 instead.
  const w = new World();
  for (const locks of [LOCK_RX, LOCK_RX | LOCK_RZ, LOCK_RX | LOCK_RY | LOCK_RZ]) {
    const body = w._createBody({
      shape: S.boxShape(3, 1, 1), mass: 12, locks,
      quaternion: [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)],
    });
    handles(w).applyAngularImpulse(body, 8, 6, 10);
    const v = new Float64Array(3);
    handles(w).getAngularVelocity(body, v);
    assert.equal(v[0], 0);
    assert.ok(Math.abs(v[1] - (locks & LOCK_RY ? 0 : 1)) < 1e-12, `Y spin ${v[1]}`);
    assert.ok(Math.abs(v[2] - (locks & LOCK_RZ ? 0 : 1)) < 1e-12, `Z spin ${v[2]}`);
  }
});
