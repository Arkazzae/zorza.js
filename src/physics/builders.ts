// Scene builders: stacks, pyramids, chains and ragdolls. Setup-time helpers
// (nothing here runs inside step()). Their trigonometry is math.ts's
// arithmetic sin and cos, so the poses they produce are the same bits in every
// JavaScript engine (ARCHITECTURE §12).

import { cos, sin } from './math.ts';
import * as S from './shapes.ts';
import type { Shape } from './shapes.ts';
import { createJoint, type Joint } from './joints.ts';
import type { Body, BodyDef, World } from './world.ts';

type Vec = ArrayLike<number>;

/** A vertical stack of `count` copies of a shape whose height is 2·halfHeight. */
export function stack(w: World, shape: Shape, count: number, base: Vec, halfHeight: number, def: BodyDef = {}, gap = 0): Body[] {
  const out: Body[] = [];
  for (let i = 0; i < count; i++) {
    out.push(w.createBody({ ...def, shape, position: [base[0], base[1] + halfHeight + i * (2 * halfHeight + gap), base[2]] }));
  }
  return out;
}

/** A 2D pyramid of cubes (half size h) in the XY plane, `rows` at the bottom: rows·(rows+1)/2 boxes. */
export function pyramid(w: World, rows: number, h: number, base: Vec, def: BodyDef = {}, gap = 0): Body[] {
  const box = S.boxFromHalfExtents(h, h, h);
  const out: Body[] = [];
  const pitch = 2 * h + gap;
  for (let row = 0; row < rows; row++) {
    const n = rows - row;
    for (let i = 0; i < n; i++) {
      out.push(w.createBody({ ...def, shape: box, position: [base[0] + (i - (n - 1) / 2) * pitch, base[1] + h + row * 2 * h, base[2]] }));
    }
  }
  return out;
}

export interface ChainOptions {
  /** First link starts here and the chain runs along `direction`. */
  start: Vec;
  direction?: Vec;
  links: number;
  linkRadius: number;
  /** Half length of each capsule's straight part. */
  linkHalfLength: number;
  /** Body the first link hangs from (the world's static body when omitted). */
  anchor?: Body;
  def?: BodyDef;
}

/** A chain of capsules joined end to end by ball joints. */
export function chain(w: World, o: ChainOptions): { bodies: Body[]; joints: Joint[] } {
  const d = o.direction ?? [1, 0, 0];
  const l = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
  const dx = d[0] / l, dy = d[1] / l, dz = d[2] / l;
  const len = 2 * (o.linkHalfLength + o.linkRadius);
  // Capsules run along local +Y: rotate +Y onto the chain direction.
  const rot = rotationFromTo(0, 1, 0, dx, dy, dz);
  const shape = S.capsuleFromHalfHeight(o.linkRadius, o.linkHalfLength);
  const bodies: Body[] = [], joints: Joint[] = [];
  let prev = o.anchor ?? w.staticBody();
  for (let i = 0; i < o.links; i++) {
    const c = (i + 0.5) * len;
    const b = w.createBody({ ...o.def, shape, position: [o.start[0] + dx * c, o.start[1] + dy * c, o.start[2] + dz * c], rotation: undefined, quaternion: rot });
    const a = i * len;
    joints.push(createJoint(w, { type: 'ball', bodyA: prev, bodyB: b, anchor: [o.start[0] + dx * a, o.start[1] + dy * a, o.start[2] + dz * a] }));
    bodies.push(b);
    prev = b;
  }
  return { bodies, joints };
}

export interface Ragdoll {
  bodies: { pelvis: Body; torso: Body; head: Body; upperArmL: Body; lowerArmL: Body; upperArmR: Body; lowerArmR: Body; thighL: Body; shinL: Body; thighR: Body; shinR: Body };
  joints: Joint[];
}

/**
 * A humanoid ragdoll standing at `position` (feet), about 1.8 m × scale tall,
 * facing −Z. Cone-twist joints at the spine, neck, shoulders and hips; hinges
 * at the elbows and knees. Parts share a negative collision group so the
 * ragdoll does not collide with itself; they default to light damping and
 * rolling resistance (override through `def`).
 */
export function ragdoll(w: World, position: Vec, scale = 1, def: BodyDef = {}, group = -7331): Ragdoll {
  const k = scale;
  const at = (x: number, y: number, z: number): number[] => [position[0] + x * k, position[1] + y * k, position[2] + z * k];
  // Limbs are soft and rough: some damping and rolling resistance let a fallen ragdoll come to rest.
  const part = (shape: Shape, p: number[], rot?: number[]): Body => w.createBody({
    density: 1000, linearDamping: 0.1, angularDamping: 0.5, rollingResistance: 0.02 * k, ...def, group, shape, position: p, rotation: undefined, quaternion: rot ?? [0, 0, 0, 1],
  });
  const limb = (h: number, r: number): Shape => S.capsuleFromHalfHeight(r * k, h * k);
  const sideways = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const pelvis = part(S.boxFromHalfExtents(0.16 * k, 0.1 * k, 0.1 * k), at(0, 1.0, 0));
  const torso = part(S.boxFromHalfExtents(0.18 * k, 0.22 * k, 0.11 * k), at(0, 1.33, 0));
  const head = part(S.sphereShape(0.11 * k), at(0, 1.68, 0));
  const upperArmL = part(limb(0.11, 0.05), at(-0.34, 1.47, 0), sideways);
  const lowerArmL = part(limb(0.1, 0.045), at(-0.62, 1.47, 0), sideways);
  const upperArmR = part(limb(0.11, 0.05), at(0.34, 1.47, 0), sideways);
  const lowerArmR = part(limb(0.1, 0.045), at(0.62, 1.47, 0), sideways);
  const thighL = part(limb(0.16, 0.07), at(-0.09, 0.69, 0));
  const shinL = part(limb(0.16, 0.055), at(-0.09, 0.27, 0));
  const thighR = part(limb(0.16, 0.07), at(0.09, 0.69, 0));
  const shinR = part(limb(0.16, 0.055), at(0.09, 0.27, 0));
  const joints: Joint[] = [];
  const cone = (a: Body, b: Body, p: number[], axis: number[], swing: number, twist: number): void => {
    joints.push(createJoint(w, { type: 'cone', bodyA: a, bodyB: b, anchor: p, axis, coneAngle: swing, twistLower: -twist, twistUpper: twist }));
  };
  const hinge = (a: Body, b: Body, p: number[], axis: number[], lo: number, hi: number): void => {
    joints.push(createJoint(w, { type: 'hinge', bodyA: a, bodyB: b, anchor: p, axis, lower: lo, upper: hi }));
  };
  cone(pelvis, torso, at(0, 1.1, 0), [0, 1, 0], 0.5, 0.4);
  cone(torso, head, at(0, 1.56, 0), [0, 1, 0], 0.6, 0.8);
  cone(torso, upperArmL, at(-0.2, 1.47, 0), [-1, 0, 0], 1.4, 0.8);
  cone(torso, upperArmR, at(0.2, 1.47, 0), [1, 0, 0], 1.4, 0.8);
  hinge(upperArmL, lowerArmL, at(-0.5, 1.47, 0), [0, 1, 0], 0, 2.4);
  hinge(upperArmR, lowerArmR, at(0.5, 1.47, 0), [0, -1, 0], 0, 2.4);
  cone(pelvis, thighL, at(-0.09, 0.92, 0), [0, -1, 0], 1.0, 0.4);
  cone(pelvis, thighR, at(0.09, 0.92, 0), [0, -1, 0], 1.0, 0.4);
  hinge(thighL, shinL, at(-0.09, 0.48, 0), [1, 0, 0], -2.4, 0);
  hinge(thighR, shinR, at(0.09, 0.48, 0), [1, 0, 0], -2.4, 0);
  return { bodies: { pelvis, torso, head, upperArmL, lowerArmL, upperArmR, lowerArmR, thighL, shinL, thighR, shinR }, joints };
}

/** Shortest rotation taking unit vector a to unit vector b (setup time). */
export function rotationFromTo(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number[] {
  const d = ax * bx + ay * by + az * bz;
  if (d < -0.999999) {
    // Opposite: any perpendicular axis, 180°.
    let px = ay, py = -ax, pz = 0;
    if (Math.sqrt(px * px + py * py + pz * pz) < 1e-6) { px = 0; py = az; pz = -ay; }
    const l = Math.sqrt(px * px + py * py + pz * pz);
    return [px / l, py / l, pz / l, 0];
  }
  const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
  const q = [cx, cy, cz, 1 + d];
  const l = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  return q.map(x => x / l);
}

/** Quaternion for `angle` radians about the unit axis (x, y, z) (setup time). */
export function axisAngle(x: number, y: number, z: number, angle: number): number[] {
  const s = sin(angle / 2);
  return [x * s, y * s, z * s, cos(angle / 2)];
}
