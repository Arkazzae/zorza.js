// Joints: fixed, ball, hinge, slider, distance, spring and cone-twist.
//
// Every joint is a set of rigid velocity rows solved in the same Gauss–Seidel
// passes as the contacts and warm started from the last substep:
//   · point constraint as a 3×3 block (ball, hinge, fixed, cone-twist),
//   · rotation lock as a 3×3 block (fixed, slider),
//   · hinge axis alignment as a 2×2 block, coupled to the point block
//     if either body locks an axis,
//   · 1D rows for limits (speculative, like contacts), motors (velocity
//     target, force-limited), springs (soft rows: an implicit spring–damper
//     whose result does not depend on how many passes run), swing cone and
//     twist limits.
// Drift is removed once per fixed step by a nonlinear position projection
// that moves the bodies without adding velocity. Angles come from the
// arithmetic-only atan2 in math.ts, so joints stay bit-reproducible.

import { fail } from '../core/assert.ts';
import type { HandleSplit } from '../core/handle.ts';
import { nextGeneration } from '../core/handle-slots.ts';
import { SINGULAR, atan2Into, quatMul, quatMulConjA, quatNormalize, quatRotate, quatRotateInv, solveSym, solveSymLocked } from './math.ts';
import { StateRegistry } from './state.ts';
import { BF_AWAKE, BODY_DYNAMIC } from './store.ts';
import type { Body, World } from './world.ts';
import { EVENT_JOINT_BREAK } from './events.ts';
import { makeSoft, softIn, type Softness } from './solver.ts';

export const JOINT_FIXED = 0, JOINT_BALL = 1, JOINT_HINGE = 2, JOINT_SLIDER = 3, JOINT_DISTANCE = 4, JOINT_SPRING = 5, JOINT_CONE = 6;
export type JointType = 'fixed' | 'ball' | 'hinge' | 'slider' | 'distance' | 'spring' | 'cone';
const TYPES: Record<JointType, number> = { fixed: JOINT_FIXED, ball: JOINT_BALL, hinge: JOINT_HINGE, slider: JOINT_SLIDER, distance: JOINT_DISTANCE, spring: JOINT_SPRING, cone: JOINT_CONE };

export const JF_COLLIDE = 1, JF_BROKEN = 2, JF_MOTOR = 4, JF_LIMIT = 8, JF_SPRING = 16;

// Parameter slots.
const J_LOWER = 0, J_UPPER = 1, J_MOTOR_SPEED = 2, J_MOTOR_MAX = 3, J_HERTZ = 4, J_DAMPING = 5,
  J_LENGTH = 6, J_MIN = 7, J_MAX = 8, J_CONE = 9, J_TWIST_LO = 10, J_TWIST_HI = 11, J_BREAK_FORCE = 12, J_BREAK_TORQUE = 13;
const NPARAM = 14;
// Impulse slots (accumulated per substep, warm started).
const I_P = 0 /* 3 */, I_A = 3 /* 3 */, I_LO = 6, I_HI = 7, I_MOTOR = 8, I_AXIAL = 9, I_SWING = 10, I_TWLO = 11, I_TWHI = 12, I_PERP = 13 /* 2 */;
const NIMP = 15;

/** What `createJoint(world, def)` takes. Positions are world points in metres, angles radians, at the time of creation. */
export interface JointDef {
  /** 'fixed', 'ball', 'hinge', 'slider', 'distance', 'spring' or 'cone'. */
  type: JointType;
  /** The first body; `world.staticBody()` attaches the joint to the world. A number or a dead body throws. */
  bodyA: Body;
  /** The second body, another than bodyA. */
  bodyB: Body;
  /** World point where the joint holds both bodies, m. @default bodyB's origin */
  anchor?: ArrayLike<number>;
  /** World point on bodyA, m, for a distance or spring joint whose ends differ. @default anchor */
  anchorA?: ArrayLike<number>;
  /** World point on bodyB, m, for a distance or spring joint whose ends differ. @default anchor */
  anchorB?: ArrayLike<number>;
  /** World axis of a hinge, a slider's direction or a cone's twist axis. @default [1, 0, 0] */
  axis?: ArrayLike<number>;
  /** Whether the two bodies still collide with each other. @default false */
  collideConnected?: boolean;
  /** Lower limit: a hinge's angle (rad), a slider's travel (m) or a distance joint's shortest length (m). @default -Infinity, or the length of a distance joint */
  lower?: number;
  /** Upper limit, in the unit of `lower`. @default Infinity, or the length of a distance joint */
  upper?: number;
  /** Whether the limits hold. @default true when lower or upper is given */
  enableLimit?: boolean;
  /** Motor speed: rad/s for a hinge, m/s for a slider. @default 0 */
  motorSpeed?: number;
  /** Most torque (N·m, hinge) or force (N, slider) the motor uses, 0 or more. @default 0 */
  maxMotorForce?: number;
  /** Whether the motor runs. @default false */
  enableMotor?: boolean;
  /** Rest length of a distance or spring joint, m. @default the distance between the anchors */
  length?: number;
  /** Spring frequency, Hz; above 0 makes a distance joint soft. @default 4 for a spring joint, else 0 */
  hertz?: number;
  /** Spring damping ratio, 0 or more; 1 stops without bouncing. @default 0.5 for a spring joint, else 0 */
  dampingRatio?: number;
  /** A cone joint's largest swing from its axis, rad. @default π */
  coneAngle?: number;
  /** A cone joint's lowest twist about its axis, rad. @default -π */
  twistLower?: number;
  /** A cone joint's highest twist about its axis, rad. @default π */
  twistUpper?: number;
  /** The joint breaks when its force passes this, N; a broken joint holds nothing and raises EVENT_JOINT_BREAK. @default Infinity */
  breakForce?: number;
  /** The joint breaks when its torque passes this, N·m. @default Infinity */
  breakTorque?: number;
  /** A number of your own, kept on the joint. @default 0 */
  userData?: number;
}

const rA = new Float64Array(3);
const rB = new Float64Array(3);
const fA = new Float64Array(4);
const fB = new Float64Array(4);
const ax = new Float64Array(9);
const bx = new Float64Array(9);
const K = new Float64Array(6);
const sol = new Float64Array(3);
const soft: Softness = { biasRate: 0, massScale: 1, impulseScale: 0 };

export class JointStore {
  /** Per-step scalars set by the world: [substep h, projection fraction]. */
  readonly stepParams = new Float64Array(2);
  /** Three scratch values per joint. Springs use bias rate and two scales for the step.
   * Hinges and cones use the first two slots for limit angles until poses change. */
  private readonly prepared: Float64Array;
  readonly capacity: number;
  readonly live: Uint8Array;
  readonly type: Uint8Array;
  readonly flags: Uint8Array;
  readonly bodyA: Int32Array;
  readonly bodyB: Int32Array;
  /** Anchors relative to the body origins, body frames. */
  readonly anchorA: Float64Array;
  readonly anchorB: Float64Array;
  /** Joint frames relative to the bodies (x axis = joint axis). */
  readonly frameA: Float64Array;
  readonly frameB: Float64Array;
  readonly param: Float64Array;
  readonly impulse: Float64Array;
  /** Peak constraint force and torque during the last step, for breaking and reporting. */
  readonly force: Float64Array;
  readonly edgeNext: Int32Array;
  readonly edgePrev: Int32Array;
  readonly userData: Float64Array;
  readonly nextFree: Int32Array;
  /** [high, freeHead, count, generation wraps] */
  readonly meta: Int32Array;
  /** The live handle of each slot (src/core/handle.ts), 0 while the slot is free. */
  readonly handle: Int32Array;
  /** Generation of the slot's current handle, or of its next one while the slot is free (1 … genLimit). */
  readonly gen: Int32Array;
  readonly slotBits: number;
  readonly genLimit: number;

  /** The joint block of a snapshot: every array registered here, in this order. */
  readonly registry = new StateRegistry();
  /** @internal The object of each slot's joint, as createJoint gave it; restore puts back the one the game holds. */
  readonly _objs: (Joint | null)[];
  private readonly snapObjs = new WeakMap<Uint8Array, (Joint | null)[]>();

  constructor(n: number, split: HandleSplit) {
    this.capacity = n;
    this._objs = new Array<Joint | null>(n).fill(null);
    this.prepared = new Float64Array(3 * n);
    this.slotBits = split.slotBits;
    this.genLimit = split.genLimit;
    // Simulation state is registered here and nowhere else; scratch rebuilt every step is not registered.
    const reg = this.registry;
    this.live = reg.u8(n);
    this.type = reg.u8(n);
    this.flags = reg.u8(n);
    this.bodyA = reg.i32(n, -1);
    this.bodyB = reg.i32(n, -1);
    this.anchorA = reg.f64(3 * n);
    this.anchorB = reg.f64(3 * n);
    this.frameA = reg.f64(4 * n);
    this.frameB = reg.f64(4 * n);
    this.param = reg.f64(NPARAM * n);
    this.impulse = reg.f64(NIMP * n);
    this.force = reg.f64(2 * n);
    this.edgeNext = reg.i32(2 * n, -1);
    this.edgePrev = reg.i32(2 * n, -1);
    this.userData = reg.f64(n);
    this.nextFree = reg.i32(n, -1);
    this.meta = reg.i32(4);
    this.meta[1] = -1;
    this.handle = reg.i32(n);
    this.gen = reg.i32(n, 1);
  }

  /** Puts every array back to the state the store was made in (restore of a snapshot taken without joints). */
  reset(): void {
    this.registry.reset();
    this.meta[1] = -1;
  }

  get count(): number { return this.meta[2]; }
  get high(): number { return this.meta[0]; }

  /** Keeps the joint objects with snapshot `buf`; the same buffer taken again reuses its array. */
  keep(buf: Uint8Array): void {
    const high = this.meta[0], kept = this.snapObjs.get(buf);
    if (kept !== undefined && kept.length === high) for (let i = 0; i < high; i++) kept[i] = this._objs[i];
    else this.snapObjs.set(buf, this._objs.slice(0, high));
  }

  /** After a restore: each live joint gets back the object that had its handle when `buf` was taken. */
  revive(w: World, buf: Uint8Array): void {
    const H = this.handle, objs = this._objs, held = this.snapObjs.get(buf);
    for (let s = 0; s < this.meta[0]; s++) {
      const h = H[s];
      if (h === 0) continue;
      // The snapshot's own object first: the object of now can carry the same handle number and be another.
      const was = held?.[s] ?? null, o = objs[s];
      objs[s] = was !== null && was.id === h ? was : o !== null && o.id === h ? o : new Joint(w, this, h, s);
    }
  }

  /**
   * Creates a joint between the bodies in slots a and b (World.createJoint
   * checks the handles); returns its slot.
   */
  create(w: World, def: JointDef, a: number, b: number): number {
    const B = w.bodies;
    const t = TYPES[def.type];
    if (t === undefined) fail(`physics: unknown joint type ${def.type}`);
    let j = this.meta[1];
    if (j >= 0) this.meta[1] = this.nextFree[j];
    else {
      j = this.meta[0];
      if (j >= this.capacity) fail(`physics: joint capacity ${this.capacity} reached; raise maxJoints`);
      this.meta[0] = j + 1;
    }
    this.meta[2]++;
    this.live[j] = 1;
    this.handle[j] = (this.gen[j] << this.slotBits) | j;
    this.type[j] = t;
    this.bodyA[j] = a; this.bodyB[j] = b;
    let f = def.collideConnected ? JF_COLLIDE : 0;
    if (def.enableMotor) f |= JF_MOTOR;
    if (def.enableLimit || (def.enableLimit === undefined && (def.lower !== undefined || def.upper !== undefined))) f |= JF_LIMIT;
    if (t === JOINT_SPRING || (def.hertz !== undefined && def.hertz > 0)) f |= JF_SPRING;
    this.flags[j] = f;
    // World anchors and frame.
    const oA = [0, 0, 0], oB = [0, 0, 0];
    w.originInto(a, oA); w.originInto(b, oB);
    const pa = def.anchorA ?? def.anchor ?? oB;
    const pb = def.anchorB ?? def.anchor ?? oB;
    const axis = def.axis ?? [1, 0, 0];
    const al = Math.sqrt(axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2]);
    if (!(al > 0)) fail('physics: joint axis must be non-zero');
    const frame = frameFromAxis(axis[0] / al, axis[1] / al, axis[2] / al);
    const qa = B.rot.subarray(4 * a, 4 * a + 4), qb = B.rot.subarray(4 * b, 4 * b + 4);
    quatRotateInv(this.anchorA, 3 * j, qa, 0, pa[0] - oA[0], pa[1] - oA[1], pa[2] - oA[2]);
    quatRotateInv(this.anchorB, 3 * j, qb, 0, pb[0] - oB[0], pb[1] - oB[1], pb[2] - oB[2]);
    quatMulConjA(this.frameA, 4 * j, qa, 0, frame, 0);
    quatMulConjA(this.frameB, 4 * j, qb, 0, frame, 0);
    const P = this.param, po = NPARAM * j;
    for (let i = 0; i < NPARAM; i++) P[po + i] = 0;
    const ddx = pb[0] - pa[0], ddy = pb[1] - pa[1], ddz = pb[2] - pa[2];
    const dist = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
    P[po + J_LOWER] = def.lower ?? (t === JOINT_DISTANCE ? dist : -Infinity);
    P[po + J_UPPER] = def.upper ?? (t === JOINT_DISTANCE ? dist : Infinity);
    P[po + J_MOTOR_SPEED] = def.motorSpeed ?? 0;
    P[po + J_MOTOR_MAX] = def.maxMotorForce ?? 0;
    P[po + J_HERTZ] = def.hertz ?? (t === JOINT_SPRING ? 4 : 0);
    P[po + J_DAMPING] = def.dampingRatio ?? (t === JOINT_SPRING ? 0.5 : 0);
    P[po + J_LENGTH] = def.length ?? dist;
    if (t === JOINT_DISTANCE) {
      P[po + J_MIN] = def.lower ?? (def.length ?? dist);
      P[po + J_MAX] = def.upper ?? (def.length ?? dist);
    } else { P[po + J_MIN] = 0; P[po + J_MAX] = Infinity; }
    P[po + J_CONE] = def.coneAngle ?? Math.PI;
    P[po + J_TWIST_LO] = def.twistLower ?? -Math.PI;
    P[po + J_TWIST_HI] = def.twistUpper ?? Math.PI;
    P[po + J_BREAK_FORCE] = def.breakForce ?? Infinity;
    P[po + J_BREAK_TORQUE] = def.breakTorque ?? Infinity;
    for (let i = 0; i < NIMP; i++) this.impulse[NIMP * j + i] = 0;
    this.force[2 * j] = 0; this.force[2 * j + 1] = 0;
    this.userData[j] = def.userData ?? 0;
    // Body joint lists.
    for (let side = 0; side < 2; side++) {
      const e = 2 * j + side, body = side === 0 ? a : b;
      this.edgePrev[e] = -1; this.edgeNext[e] = B.jointHead[body];
      if (B.jointHead[body] >= 0) this.edgePrev[B.jointHead[body]] = e;
      B.jointHead[body] = e;
    }
    w.wake(a); w.wake(b);
    if (!(f & JF_COLLIDE)) w._refilter(a, b);
    return j;
  }

  /** Destroys the live joint in slot j and bumps its generation: Joint.remove() and destroyBodyJoints only pass live ones. */
  destroy(w: World, j: number): void {
    const B = w.bodies, kept = this.flags[j] & (JF_COLLIDE | JF_BROKEN);
    w.wake(this.bodyA[j]); w.wake(this.bodyB[j]);
    for (let side = 0; side < 2; side++) {
      const e = 2 * j + side, body = side === 0 ? this.bodyA[j] : this.bodyB[j];
      const p = this.edgePrev[e], n = this.edgeNext[e];
      if (p >= 0) this.edgeNext[p] = n; else B.jointHead[body] = n;
      if (n >= 0) this.edgePrev[n] = p;
      this.edgePrev[e] = -1; this.edgeNext[e] = -1;
    }
    this.live[j] = 0;
    this.flags[j] = 0;
    this.nextFree[j] = this.meta[1];
    this.meta[1] = j;
    this.meta[2]--;
    this.handle[j] = 0;
    const g = nextGeneration(this.gen[j], this.genLimit);
    if (g === 1) this.meta[3]++;
    this.gen[j] = g;
    if (!kept) w._refilter(this.bodyA[j], this.bodyB[j]);
  }

  destroyBodyJoints(w: World, b: number): void {
    const B = w.bodies;
    while (B.jointHead[b] >= 0) this.destroy(w, B.jointHead[b] >> 1);
  }

  shouldCollide(w: World, a: number, b: number): boolean {
    const B = w.bodies;
    for (let e = B.jointHead[a]; e >= 0; e = this.edgeNext[e]) {
      const j = e >> 1;
      const other = (e & 1) === 0 ? this.bodyB[j] : this.bodyA[j];
      if (other === b && !(this.flags[j] & (JF_COLLIDE | JF_BROKEN))) return false;
    }
    return true;
  }

  /** A joint between an awake and a sleeping body wakes the sleeping one. */
  wakeConnected(w: World): void {
    const B = w.bodies, high = this.meta[0];
    for (let j = 0; j < high; j++) {
      if (!this.live[j] || (this.flags[j] & JF_BROKEN)) continue;
      const a = this.bodyA[j], b = this.bodyB[j];
      const wa = (B.flags[a] & BF_AWAKE) !== 0, wb = (B.flags[b] & BF_AWAKE) !== 0;
      if (wa !== wb) {
        if (!wa && B.type[a] === BODY_DYNAMIC) w.wake(a);
        if (!wb && B.type[b] === BODY_DYNAMIC) w.wake(b);
      }
    }
  }

  unionIslands(w: World): void {
    const B = w.bodies, high = this.meta[0];
    for (let j = 0; j < high; j++) {
      if (!this.live[j] || (this.flags[j] & JF_BROKEN)) continue;
      const a = this.bodyA[j], b = this.bodyB[j];
      if (B.type[a] !== BODY_DYNAMIC || B.type[b] !== BODY_DYNAMIC) continue;
      if (!(B.flags[a] & BF_AWAKE) || !(B.flags[b] & BF_AWAKE)) continue;
      w.union(a, b);
    }
  }

  /** Keep the force peaks across collision substeps until checkBreaks. */
  prepare(firstInner = true): void {
    const high = this.meta[0], P = this.param;
    for (let j = 0; j < high; j++) {
      if (firstInner) { this.force[2 * j] = 0; this.force[2 * j + 1] = 0; }
      const po = NPARAM * j;
      if (!(this.flags[j] & JF_SPRING) || !(P[po + J_HERTZ] > 0)) continue;
      softIn[0] = P[po + J_HERTZ]; softIn[1] = P[po + J_DAMPING]; softIn[2] = this.stepParams[0];
      makeSoft(soft);
      this.prepared[3 * j] = soft.biasRate;
      this.prepared[3 * j + 1] = soft.massScale;
      this.prepared[3 * j + 2] = soft.impulseScale;
    }
  }

  private active(w: World, j: number): boolean {
    if (!this.live[j] || (this.flags[j] & JF_BROKEN)) return false;
    const B = w.bodies;
    const a = this.bodyA[j], b = this.bodyB[j];
    return ((B.flags[a] & BF_AWAKE) !== 0 && B.type[a] === BODY_DYNAMIC) || ((B.flags[b] & BF_AWAKE) !== 0 && B.type[b] === BODY_DYNAMIC);
  }

  /** Current anchors (relative to the centres of mass) and frames into rA, rB, ax, bx. */
  private frames(w: World, j: number): void {
    const B = w.bodies;
    void rot;
    const a = this.bodyA[j], b = this.bodyB[j];
    const la = 3 * j;
    quatRotate(rA, 0, B.rot, 4 * a, this.anchorA[la] - B.localCom[3 * a], this.anchorA[la + 1] - B.localCom[3 * a + 1], this.anchorA[la + 2] - B.localCom[3 * a + 2]);
    quatRotate(rB, 0, B.rot, 4 * b, this.anchorB[la] - B.localCom[3 * b], this.anchorB[la + 1] - B.localCom[3 * b + 1], this.anchorB[la + 2] - B.localCom[3 * b + 2]);
    quatMul(fA, 0, B.rot, 4 * a, this.frameA, 4 * j);
    quatMul(fB, 0, B.rot, 4 * b, this.frameB, 4 * j);
    frameAxes(fA, ax);
    frameAxes(fB, bx);
  }

  /**
   * Applies the impulses carried from the last substep. One that alone would
   * push each dynamic body of its joint past CARRY_LIMIT times the world's
   * speed limits is dropped: on joints that cannot be satisfied it grows from
   * step to step until the state is no longer finite. The check only reads, so
   * any other joint is applied unchanged.
   */
  warmStart(w: World): void {
    const high = this.meta[0], I = this.impulse;
    const maxV = CARRY_LIMIT * w.config.maxLinearSpeed, maxW = CARRY_LIMIT * w.config.maxAngularSpeed;
    bind(w);
    for (let j = 0; j < high; j++) {
      if (!this.active(w, j)) continue;
      this.frames(w, j);
      const o = NIMP * j, t = this.type[j];
      const a = this.bodyA[j], b = this.bodyB[j];
      keepVelocities(a, b);
      if (t === JOINT_FIXED || t === JOINT_BALL || t === JOINT_HINGE || t === JOINT_CONE) {
        IMP[0] = I[o + I_P]; IMP[1] = I[o + I_P + 1]; IMP[2] = I[o + I_P + 2];
        applyLinear(a, b, rA);
      }
      IMP[0] = I[o + I_A]; IMP[1] = I[o + I_A + 1]; IMP[2] = I[o + I_A + 2];
      if (t === JOINT_HINGE) {
        // The carried alignment impulse lives in world space. As the hinge
        // turns, keep only the part in its current two constrained rows.
        // Carrying the axial component would drive the free rotation.
        const spin = ax[0] * IMP[0] + ax[1] * IMP[1] + ax[2] * IMP[2];
        I[o + I_A] = IMP[0] -= ax[0] * spin;
        I[o + I_A + 1] = IMP[1] -= ax[1] * spin;
        I[o + I_A + 2] = IMP[2] -= ax[2] * spin;
      }
      applyAngular(a, b);
      // Axis rows (limits, motor, spring) along the joint axis.
      const axial = I[o + I_LO] - I[o + I_HI] + I[o + I_MOTOR] + I[o + I_AXIAL];
      if (t === JOINT_HINGE) {
        IMP[0] = ax[0] * axial; IMP[1] = ax[1] * axial; IMP[2] = ax[2] * axial;
        applyAngular(a, b);
      } else if (t === JOINT_SLIDER) {
        farArm(a, b);
        IMP[0] = ax[0] * axial; IMP[1] = ax[1] * axial; IMP[2] = ax[2] * axial;
        applyLinear(a, b, raFar);
        const p1 = I[o + I_PERP], p2 = I[o + I_PERP + 1];
        IMP[0] = ax[3] * p1 + ax[6] * p2; IMP[1] = ax[4] * p1 + ax[7] * p2; IMP[2] = ax[5] * p1 + ax[8] * p2;
        applyLinear(a, b, raFar);
      } else if (t === JOINT_DISTANCE || t === JOINT_SPRING) {
        lineDir(a, b);
        farArm(a, b);
        IMP[0] = ld[0] * axial; IMP[1] = ld[1] * axial; IMP[2] = ld[2] * axial;
        applyLinear(a, b, raFar);
      } else if (t === JOINT_CONE) {
        const s = I[o + I_SWING];
        if (s !== 0) { swingAxis(); IMP[0] = -sw[0] * s; IMP[1] = -sw[1] * s; IMP[2] = -sw[2] * s; applyAngular(a, b); }
        const tw = I[o + I_TWLO] - I[o + I_TWHI];
        if (tw !== 0) { IMP[0] = bx[0] * tw; IMP[1] = bx[1] * tw; IMP[2] = bx[2] * tw; applyAngular(a, b); }
      }
      if (!held(0, a, maxV, maxW) && !held(6, b, maxV, maxW)) {
        restoreVelocities(a, b);
        I.fill(0, o, o + NIMP);
      }
    }
  }

  /** One velocity pass. Set first on the first pass of each loop so integration
   * between loops cannot leave stale angles. Only velocities change within a loop. */
  solve(w: World, first = true): void {
    const angles = this.prepared;
    const high = this.meta[0];
    const I = this.impulse, P = this.param;
    bind(w);
    SC[0] = this.stepParams[0]; SC[1] = 1 / this.stepParams[0];
    for (let j = 0; j < high; j++) {
      if (!this.active(w, j)) continue;
      this.frames(w, j);
      const o = NIMP * j, po = NPARAM * j, t = this.type[j], f = this.flags[j];
      const a = this.bodyA[j], b = this.bodyB[j];
      const invH = SC[1], hh = SC[0];
      // Bodies without locks have positive definite blocks: the plain solves.
      const locked = lockBits(a) | lockBits(b);
      // Rotation lock (fixed, slider) or hinge axis alignment.
      if (t === JOINT_FIXED || t === JOINT_SLIDER) {
        relAngVel(a, b);
        angularMass(a, b);
        sol[0] = -rw[0]; sol[1] = -rw[1]; sol[2] = -rw[2];
        if (locked) solveSymLocked(sol, 0, K, 0, 1); else solveSym(sol, 0, K, 0);
        I[o + I_A] += sol[0]; I[o + I_A + 1] += sol[1]; I[o + I_A + 2] += sol[2];
        IMP[0] = sol[0]; IMP[1] = sol[1]; IMP[2] = sol[2];
        applyAngular(a, b);
      } else if (t === JOINT_HINGE) {
        // Two rows perpendicular to the hinge axis (frame y and z).
        relAngVel(a, b);
        angularMass(a, b);
        if (!locked) {
          const p1x = ax[3], p1y = ax[4], p1z = ax[5], p2x = ax[6], p2y = ax[7], p2z = ax[8];
          const v1 = p1x * rw[0] + p1y * rw[1] + p1z * rw[2], v2 = p2x * rw[0] + p2y * rw[1] + p2z * rw[2];
          symQ(ax, 3, 3, 0); symQ(ax, 3, 6, 1); symQ(ax, 6, 6, 2);
          const k11 = Q[0], k12 = Q[1], k22 = Q[2];
          const det = k11 * k22 - k12 * k12;
          // Positive definite: a thin body legitimately gives a tiny determinant.
          if (det > 0) {
            const l1 = -(k22 * v1 - k12 * v2) / det, l2 = -(k11 * v2 - k12 * v1) / det;
            const lx = p1x * l1 + p2x * l2, ly = p1y * l1 + p2y * l2, lz = p1z * l1 + p2z * l2;
            I[o + I_A] += lx; I[o + I_A + 1] += ly; I[o + I_A + 2] += lz;
            IMP[0] = lx; IMP[1] = ly; IMP[2] = lz;
            applyAngular(a, b);
          }
        } else {
          anchorVel(a, b, rA);
          solveLockedHinge(a, b, false);
          I[o + I_A] += IMP[0]; I[o + I_A + 1] += IMP[1]; I[o + I_A + 2] += IMP[2];
          applyAngular(a, b);
        }
      }
      // Point constraint.
      if (t === JOINT_FIXED || t === JOINT_BALL || t === JOINT_HINGE || t === JOINT_CONE) {
        anchorVel(a, b, rA);
        pointMass(a, b);
        sol[0] = -cv[0]; sol[1] = -cv[1]; sol[2] = -cv[2];
        if (locked) solveSymLocked(sol, 0, K, 0, 0, t === JOINT_HINGE && fullHingePointRank(a, b)); else solveSym(sol, 0, K, 0);
        I[o + I_P] += sol[0]; I[o + I_P + 1] += sol[1]; I[o + I_P + 2] += sol[2];
        IMP[0] = sol[0]; IMP[1] = sol[1]; IMP[2] = sol[2];
        applyLinear(a, b, rA);
        const fm = Math.sqrt(I[o] * I[o] + I[o + 1] * I[o + 1] + I[o + 2] * I[o + 2]) * invH;
        if (fm > this.force[2 * j]) this.force[2 * j] = fm;
      }
      if (t === JOINT_HINGE) {
        // Motor and limits about the axis.
        angularMass(a, b);
        symQ(ax, 0, 0, 0);
        const k = Q[0];
        const m = k > 0 ? 1 / k : 0;
        AX[0] = ax[0]; AX[1] = ax[1]; AX[2] = ax[2];
        if (f & JF_MOTOR) {
          relAngVel(a, b);
          const cdot = ax[0] * rw[0] + ax[1] * rw[1] + ax[2] * rw[2] - P[po + J_MOTOR_SPEED];
          const maxI = P[po + J_MOTOR_MAX] * hh;
          const old = I[o + I_MOTOR];
          let ni = old - m * cdot;
          if (ni > maxI) ni = maxI; else if (ni < -maxI) ni = -maxI;
          const d = ni - old;
          I[o + I_MOTOR] = ni;
          IMP[0] = ax[0] * d; IMP[1] = ax[1] * d; IMP[2] = ax[2] * d;
          applyAngular(a, b);
        }
        if (f & JF_LIMIT) {
          if (first) { hingeAngle(); angles[3 * j] = ANG[0]; }
          const angle = angles[3 * j];
          LIM[0] = angle - P[po + J_LOWER]; LIM[1] = m; LIM[2] = invH; LIM[3] = 1;
          this.angularLimit(j, a, b, I_LO);
          LIM[0] = P[po + J_UPPER] - angle; LIM[3] = -1;
          this.angularLimit(j, a, b, I_HI);
        }
      } else if (t === JOINT_SLIDER) {
        // Two linear rows perpendicular to the axis, then motor, limits.
        farArm(a, b);
        for (let r = 0; r < 2; r++) {
          AX[0] = ax[3 + 3 * r]; AX[1] = ax[4 + 3 * r]; AX[2] = ax[5 + 3 * r];
          lineMass(a, b);
          const k = row[0];
          const m = k > 0 ? 1 / k : 0;
          anchorVel(a, b, raFar);
          const cdot = cv[0] * AX[0] + cv[1] * AX[1] + cv[2] * AX[2];
          const d = -m * cdot;
          I[o + I_PERP + r] += d;
          IMP[0] = AX[0] * d; IMP[1] = AX[1] * d; IMP[2] = AX[2] * d;
          applyLinear(a, b, raFar);
        }
        AX[0] = ax[0]; AX[1] = ax[1]; AX[2] = ax[2];
        lineMass(a, b);
        const k = row[0];
        const m = k > 0 ? 1 / k : 0;
        if (f & JF_MOTOR) {
          anchorVel(a, b, raFar);
          const cdot = cv[0] * AX[0] + cv[1] * AX[1] + cv[2] * AX[2] - P[po + J_MOTOR_SPEED];
          const maxI = P[po + J_MOTOR_MAX] * hh;
          const old = I[o + I_MOTOR];
          let ni = old - m * cdot;
          if (ni > maxI) ni = maxI; else if (ni < -maxI) ni = -maxI;
          const d = ni - old;
          I[o + I_MOTOR] = ni;
          IMP[0] = AX[0] * d; IMP[1] = AX[1] * d; IMP[2] = AX[2] * d;
          applyLinear(a, b, raFar);
        }
        if (f & JF_LIMIT) {
          sliderTranslation(a, b);
          const tr = row[0];
          LIM[0] = tr - P[po + J_LOWER]; LIM[1] = m; LIM[2] = invH; LIM[3] = 1;
          this.linearLimit(j, a, b, I_LO);
          LIM[0] = P[po + J_UPPER] - tr; LIM[3] = -1;
          this.linearLimit(j, a, b, I_HI);
        }
        const perp1 = I[o + I_PERP], perp2 = I[o + I_PERP + 1];
        const axial = I[o + I_LO] - I[o + I_HI] + I[o + I_MOTOR];
        const fm = Math.sqrt(perp1 * perp1 + perp2 * perp2 + axial * axial) * invH;
        if (fm > this.force[2 * j]) this.force[2 * j] = fm;
      } else if (t === JOINT_DISTANCE || t === JOINT_SPRING) {
        lineDir(a, b);
        const len = row[0];
        farArm(a, b);
        AX[0] = ld[0]; AX[1] = ld[1]; AX[2] = ld[2];
        lineMass(a, b);
        const k = row[0];
        const m = k > 0 ? 1 / k : 0;
        const springOn = (f & JF_SPRING) !== 0 && P[po + J_HERTZ] > 0;
        if (springOn) {
          // Soft row: implicit spring–damper towards the rest length.
          const S = this.prepared, oS = 3 * j;
          anchorVel(a, b, raFar);
          const cdot = cv[0] * AX[0] + cv[1] * AX[1] + cv[2] * AX[2];
          const C = len - P[po + J_LENGTH];
          const old = I[o + I_AXIAL];
          const ni = old - m * S[oS + 1] * (cdot + S[oS] * C) - S[oS + 2] * old;
          const d = ni - old;
          I[o + I_AXIAL] = ni;
          IMP[0] = AX[0] * d; IMP[1] = AX[1] * d; IMP[2] = AX[2] * d;
          applyLinear(a, b, raFar);
        }
        let lo: number, hi: number;
        if (t === JOINT_DISTANCE) { lo = P[po + J_MIN]; hi = P[po + J_MAX]; }
        else { lo = P[po + J_LOWER] > 0 ? P[po + J_LOWER] : 0; hi = P[po + J_UPPER]; }
        // A rigid distance joint has lo = hi; a soft one only enforces a range when given.
        if (t === JOINT_DISTANCE ? !(springOn && lo >= hi) : (f & JF_LIMIT) !== 0) {
          LIM[0] = len - lo; LIM[1] = m; LIM[2] = invH; LIM[3] = 1;
          this.linearLimit(j, a, b, I_LO);
          if (hi < 1e300) { LIM[0] = hi - len; LIM[3] = -1; this.linearLimit(j, a, b, I_HI); }
        }
        const fm = Math.abs(I[o + I_LO] - I[o + I_HI] + I[o + I_AXIAL]) * invH;
        if (fm > this.force[2 * j]) this.force[2 * j] = fm;
      } else if (t === JOINT_CONE) {
        // Swing cone: angle between the twist axes.
        const c = ax[0] * bx[0] + ax[1] * bx[1] + ax[2] * bx[2];
        const sx = ax[1] * bx[2] - ax[2] * bx[1], sy = ax[2] * bx[0] - ax[0] * bx[2], sz = ax[0] * bx[1] - ax[1] * bx[0];
        const s = Math.sqrt(sx * sx + sy * sy + sz * sz);
        if (first) {
          ANG[0] = s; ANG[1] = c; atan2Into(ANG, 0);
          angles[3 * j] = ANG[0];
          twistAngle();
          angles[3 * j + 1] = ANG[0];
        }
        const swing = angles[3 * j];
        const cone = P[po + J_CONE];
        if (cone < 3.14159 && s > 1e-9) {
          swingAxis();
          angularMass(a, b);
          symQ(sw, 0, 0, 0);
          const k = Q[0];
          const m = k > 0 ? 1 / k : 0;
          // C = cone − swing ≥ 0, Ċ = −sw·(ωB − ωA); the impulse turns B back towards A's axis.
          const C = cone - swing;
          relAngVel(a, b);
          const cdot = -(sw[0] * rw[0] + sw[1] * rw[1] + sw[2] * rw[2]);
          const bias = C > 0 ? C * invH : 0;
          const old = I[o + I_SWING];
          let ni = old - m * (cdot + bias);
          if (ni < 0) ni = 0;
          const d = ni - old;
          I[o + I_SWING] = ni;
          IMP[0] = -sw[0] * d; IMP[1] = -sw[1] * d; IMP[2] = -sw[2] * d;
          applyAngular(a, b);
        } else I[o + I_SWING] = 0;
        // Twist about B's twist axis.
        const tw = angles[3 * j + 1];
        angularMass(a, b);
        symQ(bx, 0, 0, 0);
        const k = Q[0];
        const m = k > 0 ? 1 / k : 0;
        AX[0] = bx[0]; AX[1] = bx[1]; AX[2] = bx[2];
        if (P[po + J_TWIST_LO] > -3.14159) { LIM[0] = tw - P[po + J_TWIST_LO]; LIM[1] = m; LIM[2] = invH; LIM[3] = 1; this.angularLimit(j, a, b, I_TWLO); }
        if (P[po + J_TWIST_HI] < 3.14159) { LIM[0] = P[po + J_TWIST_HI] - tw; LIM[1] = m; LIM[2] = invH; LIM[3] = -1; this.angularLimit(j, a, b, I_TWHI); }
      }
      let tq: number;
      if (t === JOINT_CONE) {
        const swing = I[o + I_SWING], twist = I[o + I_TWLO] - I[o + I_TWHI];
        tq = Math.sqrt(swing * swing + twist * twist) * invH;
      } else {
        tq = Math.sqrt(I[o + 3] * I[o + 3] + I[o + 4] * I[o + 4] + I[o + 5] * I[o + 5]) * invH;
      }
      if (tq > this.force[2 * j + 1]) this.force[2 * j + 1] = tq;
    }
  }

  /**
   * Speculative limit row about AX: C (LIM[0]) ≥ 0 with impulse ≥ 0 along
   * LIM[3]·AX; LIM[1] effective mass, LIM[2] 1/h.
   */
  private angularLimit(j: number, a: number, b: number, slot: number): void {
    const I = this.impulse, o = NIMP * j;
    const C = LIM[0], m = LIM[1], invH = LIM[2], sign = LIM[3];
    relAngVel(a, b);
    const cdot = sign * (AX[0] * rw[0] + AX[1] * rw[1] + AX[2] * rw[2]);
    const bias = C > 0 ? C * invH : 0;
    const old = I[o + slot];
    let ni = old - m * (cdot + bias);
    if (ni < 0) ni = 0;
    const d = (ni - old) * sign;
    I[o + slot] = ni;
    IMP[0] = AX[0] * d; IMP[1] = AX[1] * d; IMP[2] = AX[2] * d;
    applyAngular(a, b);
  }

  /** Linear speculative limit row along AX between the anchors (A's arm in raFar). */
  private linearLimit(j: number, a: number, b: number, slot: number): void {
    const I = this.impulse, o = NIMP * j;
    const C = LIM[0], m = LIM[1], invH = LIM[2], sign = LIM[3];
    anchorVel(a, b, raFar);
    const cdot = sign * (cv[0] * AX[0] + cv[1] * AX[1] + cv[2] * AX[2]);
    const bias = C > 0 ? C * invH : 0;
    const old = I[o + slot];
    let ni = old - m * (cdot + bias);
    if (ni < 0) ni = 0;
    const d = (ni - old) * sign;
    I[o + slot] = ni;
    IMP[0] = AX[0] * d; IMP[1] = AX[1] * d; IMP[2] = AX[2] * d;
    applyLinear(a, b, raFar);
  }

  store(_w: World): void { /* impulses live in the registered arrays already */ }

  /**
   * Position projection: removes joint drift by moving the bodies (no
   * velocity change), `iterations` Gauss–Seidel passes with fraction beta.
   */
  project(w: World, iterations: number): void {
    const high = this.meta[0], P = this.param;
    bind(w);
    SC[2] = this.stepParams[1];
    for (let it = 0; it < iterations; it++) {
      for (let j = 0; j < high; j++) {
        if (!this.active(w, j)) continue;
        const t = this.type[j], po = NPARAM * j, f = this.flags[j];
        const a = this.bodyA[j], b = this.bodyB[j];
        const be = SC[2];
        const locked = lockBits(a) | lockBits(b);
        this.frames(w, j);
        if (t === JOINT_FIXED || t === JOINT_SLIDER) {
          relRotationError();
          angularMass(a, b);
          sol[0] = -be * er[0]; sol[1] = -be * er[1]; sol[2] = -be * er[2];
          if (locked) solveSymLocked(sol, 0, K, 0, 1); else solveSym(sol, 0, K, 0);
          IMP[0] = sol[0]; IMP[1] = sol[1]; IMP[2] = sol[2];
          moveAngular(a, b);
          this.frames(w, j);
        } else if (t === JOINT_HINGE) {
          // Axis misalignment ax × bx, perpendicular to the axis.
          const ex = ax[1] * bx[2] - ax[2] * bx[1], ey = ax[2] * bx[0] - ax[0] * bx[2], ez = ax[0] * bx[1] - ax[1] * bx[0];
          angularMass(a, b);
          if (locked) {
            cv[0] = be * (pos[3 * b] + rB[0] - pos[3 * a] - rA[0]);
            cv[1] = be * (pos[3 * b + 1] + rB[1] - pos[3 * a + 1] - rA[1]);
            cv[2] = be * (pos[3 * b + 2] + rB[2] - pos[3 * a + 2] - rA[2]);
            rw[0] = be * ex; rw[1] = be * ey; rw[2] = be * ez;
            solveLockedHinge(a, b, true);
            // Apply both torques in the same rotation. The point pass below
            // also corrects the nonlinear remainder and any limit rotation.
            moveLinear(a, b, rA, sol, IMP);
            this.frames(w, j);
          } else {
            sol[0] = -be * ex; sol[1] = -be * ey; sol[2] = -be * ez;
            solveSym(sol, 0, K, 0);
            IMP[0] = sol[0]; IMP[1] = sol[1]; IMP[2] = sol[2];
            moveAngular(a, b);
            this.frames(w, j);
          }
          if (f & JF_LIMIT) {
            hingeAngle();
            const angle = ANG[0];
            let C = 0;
            if (angle < P[po + J_LOWER]) C = angle - P[po + J_LOWER];
            else if (angle > P[po + J_UPPER]) C = angle - P[po + J_UPPER];
            if (C !== 0) {
              angularMass(a, b);
              symQ(ax, 0, 0, 0);
              const k = Q[0];
              const l = k > 0 ? -be * C / k : 0;
              IMP[0] = ax[0] * l; IMP[1] = ax[1] * l; IMP[2] = ax[2] * l;
              moveAngular(a, b);
              this.frames(w, j);
            }
          }
        } else if (t === JOINT_CONE) {
          const c = ax[0] * bx[0] + ax[1] * bx[1] + ax[2] * bx[2];
          const sx = ax[1] * bx[2] - ax[2] * bx[1], sy = ax[2] * bx[0] - ax[0] * bx[2], sz = ax[0] * bx[1] - ax[1] * bx[0];
          const s = Math.sqrt(sx * sx + sy * sy + sz * sz);
          ANG[0] = s; ANG[1] = c; atan2Into(ANG, 0);
          const swing = ANG[0], cone = P[po + J_CONE];
          if (swing > cone) {
            swingAxis();
            ANG[0] = -be * (swing - cone);
            projectConeLimit(a, b, sw);
            this.frames(w, j);
          }
          const lo = P[po + J_TWIST_LO], hi = P[po + J_TWIST_HI];
          if (lo > -Math.PI || hi < Math.PI) {
            twistAngle();
            const twist = ANG[0];
            const error = twist < lo ? twist - lo : twist > hi ? twist - hi : 0;
            if (error !== 0) {
              ANG[0] = -be * error;
              projectConeLimit(a, b, bx);
              this.frames(w, j);
            }
          }
        }
        if (t === JOINT_FIXED || t === JOINT_BALL || t === JOINT_HINGE || t === JOINT_CONE) {
          const cx = pos[3 * b] + rB[0] - pos[3 * a] - rA[0];
          const cy = pos[3 * b + 1] + rB[1] - pos[3 * a + 1] - rA[1];
          const cz = pos[3 * b + 2] + rB[2] - pos[3 * a + 2] - rA[2];
          pointMass(a, b);
          sol[0] = -be * cx; sol[1] = -be * cy; sol[2] = -be * cz;
          if (locked) solveSymLocked(sol, 0, K, 0, 0, t === JOINT_HINGE && fullHingePointRank(a, b)); else solveSym(sol, 0, K, 0);
          IMP[0] = sol[0]; IMP[1] = sol[1]; IMP[2] = sol[2];
          moveLinear(a, b, rA);
        } else if (t === JOINT_SLIDER) {
          // Perpendicular offset, then translation limits.
          for (let r = 0; r < 2; r++) {
            const dx = pos[3 * b] + rB[0] - pos[3 * a] - rA[0], dy = pos[3 * b + 1] + rB[1] - pos[3 * a + 1] - rA[1], dz = pos[3 * b + 2] + rB[2] - pos[3 * a + 2] - rA[2];
            AX[0] = ax[3 + 3 * r]; AX[1] = ax[4 + 3 * r]; AX[2] = ax[5 + 3 * r];
            const C = dx * AX[0] + dy * AX[1] + dz * AX[2];
            farArm(a, b);
            lineMass(a, b);
            const k = row[0];
            const l = k > 0 ? -be * C / k : 0;
            IMP[0] = AX[0] * l; IMP[1] = AX[1] * l; IMP[2] = AX[2] * l;
            moveLinear(a, b, raFar);
            this.frames(w, j);
          }
          if (f & JF_LIMIT) {
            sliderTranslation(a, b);
            const tr = row[0];
            let C = 0;
            if (tr < P[po + J_LOWER]) C = tr - P[po + J_LOWER];
            else if (tr > P[po + J_UPPER]) C = tr - P[po + J_UPPER];
            if (C !== 0) {
              farArm(a, b);
              AX[0] = ax[0]; AX[1] = ax[1]; AX[2] = ax[2];
              lineMass(a, b);
              const k = row[0];
              const l = k > 0 ? -be * C / k : 0;
              IMP[0] = AX[0] * l; IMP[1] = AX[1] * l; IMP[2] = AX[2] * l;
              moveLinear(a, b, raFar);
            }
          }
        } else if (t === JOINT_DISTANCE || (t === JOINT_SPRING && (f & JF_LIMIT))) {
          lineDir(a, b);
          const len = row[0];
          let lo: number, hi: number;
          if (t === JOINT_DISTANCE) { lo = P[po + J_MIN]; hi = P[po + J_MAX]; }
          else { lo = P[po + J_LOWER] > 0 ? P[po + J_LOWER] : 0; hi = P[po + J_UPPER]; }
          const springOn = (f & JF_SPRING) !== 0 && P[po + J_HERTZ] > 0;
          let C = 0;
          if (len < lo) C = len - lo; else if (len > hi) C = len - hi;
          if (C !== 0 && !(t === JOINT_DISTANCE && springOn && lo >= hi)) {
            farArm(a, b);
            AX[0] = ld[0]; AX[1] = ld[1]; AX[2] = ld[2];
            lineMass(a, b);
            const k = row[0];
            const l = k > 0 ? -be * C / k : 0;
            IMP[0] = AX[0] * l; IMP[1] = AX[1] * l; IMP[2] = AX[2] * l;
            moveLinear(a, b, raFar);
          }
        }
      }
    }
  }

  /** Breaks joints whose force or torque exceeded their thresholds this step. */
  checkBreaks(w: World): void {
    const high = this.meta[0], P = this.param;
    for (let j = 0; j < high; j++) {
      if (!this.live[j] || (this.flags[j] & JF_BROKEN)) continue;
      const po = NPARAM * j;
      const fo = this.force[2 * j], tq = this.force[2 * j + 1];
      if (fo > P[po + J_BREAK_FORCE] || tq > P[po + J_BREAK_TORQUE]) {
        this.flags[j] |= JF_BROKEN;
        for (let i = 0; i < NIMP; i++) this.impulse[NIMP * j + i] = 0;
        // Handles, not slots: the game may read the queue after a slot was reused.
        const e = w.events.push(EVENT_JOINT_BREAK, this.handle[j], 0, w.bodies.handle[this.bodyA[j]], w.bodies.handle[this.bodyB[j]]);
        if (e >= 0) w.events.impulse[e] = fo > P[po + J_BREAK_FORCE] ? fo : tq;
        w.wake(this.bodyA[j]); w.wake(this.bodyB[j]);
        if (!(this.flags[j] & JF_COLLIDE)) w._refilter(this.bodyA[j], this.bodyB[j]);
      }
    }
  }

  setMotor(j: number, speed: number, maxForce: number, enable = true): void {
    const po = NPARAM * j;
    this.param[po + J_MOTOR_SPEED] = speed;
    this.param[po + J_MOTOR_MAX] = maxForce;
    if (enable) this.flags[j] |= JF_MOTOR;
    else {
      this.flags[j] &= ~JF_MOTOR;
      this.impulse[NIMP * j + I_MOTOR] = 0;
    }
  }

  setLimits(j: number, lower: number, upper: number, enable = true): void {
    const po = NPARAM * j;
    this.param[po + J_LOWER] = lower;
    this.param[po + J_UPPER] = upper;
    const distance = this.type[j] === JOINT_DISTANCE;
    if (distance) {
      this.param[po + J_MIN] = enable ? lower : 0;
      this.param[po + J_MAX] = enable ? upper : Infinity;
    }
    if (enable) this.flags[j] |= JF_LIMIT; else this.flags[j] &= ~JF_LIMIT;
    // Warm start must never replay a row the velocity solver will skip.
    if (!enable || (distance && (this.flags[j] & JF_SPRING) && lower >= upper)) {
      this.impulse[NIMP * j + I_LO] = this.impulse[NIMP * j + I_HI] = 0;
    } else if (upper >= 1e300) this.impulse[NIMP * j + I_HI] = 0;
  }

  setSpring(j: number, hertz: number, dampingRatio: number, length?: number): void {
    const po = NPARAM * j;
    this.param[po + J_HERTZ] = hertz;
    this.param[po + J_DAMPING] = dampingRatio;
    if (length !== undefined) this.param[po + J_LENGTH] = length;
    if (hertz > 0) {
      this.flags[j] |= JF_SPRING;
      if (this.type[j] === JOINT_DISTANCE && this.param[po + J_MIN] >= this.param[po + J_MAX]) {
        this.impulse[NIMP * j + I_LO] = this.impulse[NIMP * j + I_HI] = 0;
      }
    } else {
      this.flags[j] &= ~JF_SPRING;
      this.impulse[NIMP * j + I_AXIAL] = 0;
    }
  }

  /** Hinge angle (rad) or slider translation (m); distance joints: current length. */
  value(w: World, j: number): number {
    bind(w);
    this.frames(w, j);
    const t = this.type[j];
    if (t === JOINT_HINGE) { hingeAngle(); return ANG[0]; }
    if (t === JOINT_CONE) { twistAngle(); return ANG[0]; }
    if (t === JOINT_SLIDER) sliderTranslation(this.bodyA[j], this.bodyB[j]);
    else lineDir(this.bodyA[j], this.bodyB[j]);
    return row[0];
  }

  /** World anchors of joint j: A's at out[0..3), B's at out[3..6). */
  anchors(w: World, j: number, out: Float64Array | Float32Array | number[]): void {
    this.frames(w, j);
    const B = w.bodies, a = this.bodyA[j], b = this.bodyB[j];
    out[0] = B.pos[3 * a] + rA[0]; out[1] = B.pos[3 * a + 1] + rA[1]; out[2] = B.pos[3 * a + 2] + rA[2];
    out[3] = B.pos[3 * b] + rB[0]; out[4] = B.pos[3 * b + 1] + rB[1]; out[5] = B.pos[3 * b + 2] + rB[2];
  }

  isBroken(j: number): boolean { return (this.flags[j] & JF_BROKEN) !== 0; }
}

// ---- row helpers ---------------------------------------------------------------
// Module scratch and body arrays bound once per pass. Doubles go through
// arrays (IMP, AX, LIM, SC) rather than call arguments: V8 boxes doubles
// passed to calls it does not inline, and these run every solver pass.

let vel: Float64Array = new Float64Array(0), pos: Float64Array = new Float64Array(0), mv: Float64Array = new Float64Array(0), iw: Float64Array = new Float64Array(0), rot: Float64Array = new Float64Array(0);
let delta: Float64Array = new Float64Array(0);
let locks: Uint8Array = new Uint8Array(0), bflags: Uint8Array = new Uint8Array(0), btype: Uint8Array = new Uint8Array(0);
function bind(w: World): void {
  const B = w.bodies;
  vel = B.vel; pos = B.pos; mv = B.invMassVec; iw = B.invInertiaWorld; rot = B.rot; delta = B.delta;
  locks = B.locks; bflags = B.flags; btype = B.type;
}

/**
 * Lock bits of a body that takes part in the solve (awake and dynamic); 0 for
 * any other, whose rows are all zero and which a partner without locks makes
 * positive definite. Either body's bits send the joint's blocks to the solves
 * that allow for zero rows.
 */
function lockBits(b: number): number {
  return (bflags[b] & BF_AWAKE) !== 0 && btype[b] === BODY_DYNAMIC ? locks[b] : 0;
}

/** Impulse (or projection step) vector. */
const IMP = new Float64Array(3);
/** Row axis. */
const AX = new Float64Array(3);
/** Limit row inputs: C, effective mass, 1/h, sign. */
const LIM = new Float64Array(4);
/** Pass scalars: h, 1/h, beta. */
const SC = new Float64Array(3);

const rw = new Float64Array(3);
const cv = new Float64Array(3);
const ld = new Float64Array(3);
const sw = new Float64Array(3);
const er = new Float64Array(3);
const rel = new Float64Array(4);
const raFar = new Float64Array(3);

/** Rotation whose x axis is the unit vector (x, y, z) (setup time). */
function frameFromAxis(x: number, y: number, z: number): Float64Array {
  // Shortest rotation from +X to the axis.
  const q = new Float64Array(4);
  if (x < -0.999999) { q[0] = 0; q[1] = 1; q[2] = 0; q[3] = 0; return q; }
  q[0] = 0; q[1] = -z; q[2] = y; q[3] = 1 + x;
  quatNormalize(q, 0);
  return q;
}

/** Axes of a frame quaternion: x at out[0..3), y at [3..6), z at [6..9). */
function frameAxes(q: Float64Array, out: Float64Array): void {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  out[0] = 1 - 2 * (y * y + z * z); out[1] = 2 * (x * y + w * z); out[2] = 2 * (x * z - w * y);
  out[3] = 2 * (x * y - w * z); out[4] = 1 - 2 * (x * x + z * z); out[5] = 2 * (y * z + w * x);
  out[6] = 2 * (x * z + w * y); out[7] = 2 * (y * z - w * x); out[8] = 1 - 2 * (x * x + y * y);
}

// V8 boxes floating-point arguments and results at call sites it cannot
// inline. Keep the row values in shared scratch, as for the vector solves.
const Q = new Float64Array(3);
const ANG = new Float64Array(2);
const row = new Float64Array(1);

/** Q[out] = uᵀ·K·v where u and v start at i and j of the frame. */
function symQ(frame: Float64Array, i: number, j: number, out: number): void {
  const ux = frame[i], uy = frame[i + 1], uz = frame[i + 2], vx = frame[j], vy = frame[j + 1], vz = frame[j + 2];
  Q[out] = ux * (K[0] * vx + K[3] * vy + K[4] * vz) + uy * (K[3] * vx + K[1] * vy + K[5] * vz) + uz * (K[4] * vx + K[5] * vy + K[2] * vz);
}

function relAngVel(a: number, b: number): void {
  rw[0] = vel[6 * b + 3] - vel[6 * a + 3]; rw[1] = vel[6 * b + 4] - vel[6 * a + 4]; rw[2] = vel[6 * b + 5] - vel[6 * a + 5];
}

/** K = IA⁻¹ + IB⁻¹ (world). */
function angularMass(a: number, b: number): void {
  for (let i = 0; i < 6; i++) K[i] = iw[6 * a + i] + iw[6 * b + i];
}

/** Velocity of B's anchor relative to A's (A's arm ra), into cv. */
function anchorVel(a: number, b: number, ra: Float64Array): void {
  const wax = vel[6 * a + 3], way = vel[6 * a + 4], waz = vel[6 * a + 5];
  const wbx = vel[6 * b + 3], wby = vel[6 * b + 4], wbz = vel[6 * b + 5];
  cv[0] = vel[6 * b] + wby * rB[2] - wbz * rB[1] - vel[6 * a] - (way * ra[2] - waz * ra[1]);
  cv[1] = vel[6 * b + 1] + wbz * rB[0] - wbx * rB[2] - vel[6 * a + 1] - (waz * ra[0] - wax * ra[2]);
  cv[2] = vel[6 * b + 2] + wbx * rB[1] - wby * rB[0] - vel[6 * a + 2] - (wax * ra[1] - way * ra[0]);
}

const arms = new Float64Array(6);

function dotArm(o: number, x: Float64Array): number {
  return arms[o] * x[0] + arms[o + 1] * x[1] + arms[o + 2] * x[2];
}

/** Column of U. Change of relative anchor velocity under one angular row. */
function armColumn(a: number, b: number, axis: Float64Array, offset: number, j: number): void {
  const x = axis[offset], y = axis[offset + 1], z = axis[offset + 2];
  arms[j] = arms[j + 1] = arms[j + 2] = 0;
  for (let i = 0; i < 2; i++) {
    const o = 6 * (i === 0 ? a : b), r = i === 0 ? rA : rB;
    const wx = iw[o] * x + iw[o + 3] * y + iw[o + 4] * z;
    const wy = iw[o + 3] * x + iw[o + 1] * y + iw[o + 5] * z;
    const wz = iw[o + 4] * x + iw[o + 5] * y + iw[o + 2] * z;
    arms[j] += wy * r[2] - wz * r[1];
    arms[j + 1] += wz * r[0] - wx * r[2];
    arms[j + 2] += wx * r[1] - wy * r[0];
  }
}

/**
 * Correct a cone limit around the shared anchor. A pure rotation separates
 * the anchors by U times the torque, particularly on a long arm. Project
 * out that motion with the point impulse −K⁺ U before measuring the
 * angular response. A redundant row (no motion left) needs no impulse.
 * Keep the original torque from the free angular mass, since dividing
 * by the smaller constrained response would amplify near-dependent rows.
 * Iterations then reduce the angle more gradually on a long arm.
 * ANG[0] holds the requested correction in radians. The normal point pass
 * addresses any existing drift and the nonlinear remainder.
 */
function projectConeLimit(a: number, b: number, axis: Float64Array): void {
  angularMass(a, b);
  const scale = K[0] + K[1] + K[2];
  symQ(axis, 0, 0, 0);
  armColumn(a, b, axis, 0, 0);
  pointMass(a, b);
  sol[0] = arms[0]; sol[1] = arms[1]; sol[2] = arms[2];
  if (lockBits(a) | lockBits(b)) solveSymLocked(sol, 0, K, 0, 0);
  else solveSym(sol, 0, K, 0);
  const k = Q[0] - dotArm(0, sol);
  if (!(k > SINGULAR * scale) || !(Q[0] > 0)) return;
  const l = ANG[0] / Q[0];
  for (let i = 0; i < 3; i++) {
    sol[i] *= -l;
    IMP[i] = axis[i] * l;
  }
  moveLinear(a, b, rA, sol, IMP);
}

// All three translations suffice. A body free to rotate also spans the
// plane perpendicular to its arm. One free translation with a component
// along that arm then fills the third direction. Otherwise keep the
// existing numerical rank test, including for genuinely redundant rows.
function fullHingePointRank(a: number, b: number): boolean {
  const x = mv[3 * a] + mv[3 * b] > 0;
  const y = mv[3 * a + 1] + mv[3 * b + 1] > 0;
  const z = mv[3 * a + 2] + mv[3 * b + 2] > 0;
  if (x && y && z) return true;
  for (let i = 0; i < 2; i++) {
    const o = 6 * (i === 0 ? a : b), r = i === 0 ? rA : rB;
    if (iw[o] > 0 && iw[o + 1] > 0 && iw[o + 2] > 0 &&
      ((x && r[0] !== 0) || (y && r[1] !== 0) || (z && r[2] !== 0))) return true;
  }
  return false;
}

/**
 * A lock can make the point and angular rows of a hinge nearly parallel.
 * Solving the blocks independently then recycles a large impulse between
 * substeps. Eliminate the point block K from the five-row system. The
 * angular pair sees Q − Uᵀ K⁺ U and the corresponding relative velocity
 * minus Uᵀ K⁺ cv. The usual point solve after the angular impulse is the
 * back substitution, including for a rank-deficient K. For a position
 * correction the two torques must be applied together, so also return the
 * linear impulse in sol. In both paths IMP holds the angular impulse.
 */
function solveLockedHinge(a: number, b: number, project: boolean): void {
  const kt = K[0] + K[1] + K[2];
  const p1x = ax[3], p1y = ax[4], p1z = ax[5], p2x = ax[6], p2y = ax[7], p2z = ax[8];
  symQ(ax, 3, 3, 0); symQ(ax, 3, 6, 1); symQ(ax, 6, 6, 2);
  armColumn(a, b, ax, 3, 0);
  armColumn(a, b, ax, 6, 3);
  pointMass(a, b);
  const fullRank = fullHingePointRank(a, b);
  for (let j = 0; j <= 3; j += 3) {
    sol[0] = arms[j]; sol[1] = arms[j + 1]; sol[2] = arms[j + 2];
    solveSymLocked(sol, 0, K, 0, 0, fullRank);
    if (j === 0) Q[0] -= dotArm(0, sol);
    else { Q[1] -= dotArm(0, sol); Q[2] -= dotArm(3, sol); }
  }
  sol[0] = cv[0]; sol[1] = cv[1]; sol[2] = cv[2];
  solveSymLocked(sol, 0, K, 0, 0, fullRank);
  const v1 = p1x * rw[0] + p1y * rw[1] + p1z * rw[2] - dotArm(0, sol);
  const v2 = p2x * rw[0] + p2y * rw[1] + p2z * rw[2] - dotArm(3, sol);
  const k11 = Q[0], k12 = Q[1], k22 = Q[2];
  const det = k11 * k22 - k12 * k12;
  // Singularity is judged against the whole angular block, not against
  // k11 and k22: with locked rotations a row that rounding tilts off a
  // locked axis (frame axes carry 1/√2 terms) keeps a pivot near 1e-32
  // of the block, and solving it would stop the hinge's own rotation.
  let l1 = 0, l2 = 0;
  if (det > SINGULAR * kt * kt) {
    l1 = -(k22 * v1 - k12 * v2) / det; l2 = -(k11 * v2 - k12 * v1) / det;
  } else {
    const lim = SINGULAR * kt;
    if (k11 > lim && k22 > lim) {
      if (det > SINGULAR * (k11 * k22)) { l1 = -(k22 * v1 - k12 * v2) / det; l2 = -(k11 * v2 - k12 * v1) / det; }
      else {
        // Rank 1: the block over its trace squared is its pseudo-inverse.
        const t2 = (k11 + k22) * (k11 + k22);
        l1 = -(k11 * v1 + k12 * v2) / t2; l2 = -(k12 * v1 + k22 * v2) / t2;
      }
    } else if (k11 > lim) l1 = -v1 / k11;
    else if (k22 > lim) l2 = -v2 / k22;
  }
  const lx = p1x * l1 + p2x * l2, ly = p1y * l1 + p2y * l2, lz = p1z * l1 + p2z * l2;
  IMP[0] = lx; IMP[1] = ly; IMP[2] = lz;
  if (project) {
    for (let j = 0; j < 3; j++) sol[j] = -cv[j] - arms[j] * l1 - arms[j + 3] * l2;
    solveSymLocked(sol, 0, K, 0, 0, fullRank);
  }
}

/** 3×3 point-constraint mass matrix into K (symmetric). */
function pointMass(a: number, b: number): void {
  let k00 = mv[3 * a] + mv[3 * b], k11 = mv[3 * a + 1] + mv[3 * b + 1], k22 = mv[3 * a + 2] + mv[3 * b + 2];
  let k01 = 0, k02 = 0, k12 = 0;
  for (let s = 0; s < 2; s++) {
    const r = s === 0 ? rA : rB, o = 6 * (s === 0 ? a : b);
    const i0 = iw[o], i1 = iw[o + 1], i2 = iw[o + 2], i3 = iw[o + 3], i4 = iw[o + 4], i5 = iw[o + 5];
    const x = r[0], y = r[1], z = r[2];
    // Columns u_i = r × e_i: u0 = (0, z, −y), u1 = (−z, 0, x), u2 = (y, −x, 0); Q(u, v) = u·I·v.
    const a0y = i1 * z - i5 * y, a0z = i5 * z - i2 * y;                             // I·u0 (its x is not needed)
    const a1x = -i0 * z + i4 * x, a1y = -i3 * z + i5 * x, a1z = -i4 * z + i2 * x;   // I·u1
    const a2x = i0 * y - i3 * x, a2y = i3 * y - i1 * x, a2z = i4 * y - i5 * x;      // I·u2
    k00 += z * a0y - y * a0z;
    k11 += -z * a1x + x * a1z;
    k22 += y * a2x - x * a2y;
    k01 += z * a1y - y * a1z;
    k02 += z * a2y - y * a2z;
    k12 += -z * a2x + x * a2z;
  }
  K[0] = k00; K[1] = k11; K[2] = k22; K[3] = k01; K[4] = k02; K[5] = k12;
}

/** Linear impulse IMP on B at its anchor, −IMP on A at arm ra. */
function applyLinear(a: number, b: number, ra: Float64Array): void {
  const px = IMP[0], py = IMP[1], pz = IMP[2];
  vel[6 * a] -= mv[3 * a] * px; vel[6 * a + 1] -= mv[3 * a + 1] * py; vel[6 * a + 2] -= mv[3 * a + 2] * pz;
  vel[6 * b] += mv[3 * b] * px; vel[6 * b + 1] += mv[3 * b + 1] * py; vel[6 * b + 2] += mv[3 * b + 2] * pz;
  let tx = ra[1] * pz - ra[2] * py, ty = ra[2] * px - ra[0] * pz, tz = ra[0] * py - ra[1] * px;
  let o = 6 * a;
  vel[o + 3] -= iw[o] * tx + iw[o + 3] * ty + iw[o + 4] * tz;
  vel[o + 4] -= iw[o + 3] * tx + iw[o + 1] * ty + iw[o + 5] * tz;
  vel[o + 5] -= iw[o + 4] * tx + iw[o + 5] * ty + iw[o + 2] * tz;
  tx = rB[1] * pz - rB[2] * py; ty = rB[2] * px - rB[0] * pz; tz = rB[0] * py - rB[1] * px;
  o = 6 * b;
  vel[o + 3] += iw[o] * tx + iw[o + 3] * ty + iw[o + 4] * tz;
  vel[o + 4] += iw[o + 3] * tx + iw[o + 1] * ty + iw[o + 5] * tz;
  vel[o + 5] += iw[o + 4] * tx + iw[o + 5] * ty + iw[o + 2] * tz;
}

/**
 * How many times the speed limits a carried impulse may change a body's speed.
 * Not 1: in a hard landing a ragdoll's joints carry impulses that alone turn a
 * limb over thirty times faster than the limit, and the other joints cancel it.
 */
const CARRY_LIMIT = 100;

/** Velocities of a joint's two bodies before its carried impulse. */
const was = new Float64Array(12);

function keepVelocities(a: number, b: number): void {
  for (let k = 0; k < 6; k++) { was[k] = vel[6 * a + k]; was[6 + k] = vel[6 * b + k]; }
}

function restoreVelocities(a: number, b: number): void {
  for (let k = 0; k < 6; k++) { vel[6 * a + k] = was[k]; vel[6 * b + k] = was[6 + k]; }
}

/**
 * Whether body `i` is dynamic and changed by no more than the limits since
 * keepVelocities (false for a change that is not a number).
 */
function held(at: number, i: number, maxV: number, maxW: number): boolean {
  if (btype[i] !== BODY_DYNAMIC) return false;
  const o = 6 * i;
  const x = vel[o] - was[at], y = vel[o + 1] - was[at + 1], z = vel[o + 2] - was[at + 2];
  const u = vel[o + 3] - was[at + 3], v = vel[o + 4] - was[at + 4], t = vel[o + 5] - was[at + 5];
  return x * x + y * y + z * z <= maxV * maxV && u * u + v * v + t * t <= maxW * maxW;
}

/** Angular impulse IMP: −IMP on A, +IMP on B. */
function applyAngular(a: number, b: number): void {
  const lx = IMP[0], ly = IMP[1], lz = IMP[2];
  if (lx === 0 && ly === 0 && lz === 0) return;
  let o = 6 * a;
  vel[o + 3] -= iw[o] * lx + iw[o + 3] * ly + iw[o + 4] * lz;
  vel[o + 4] -= iw[o + 3] * lx + iw[o + 1] * ly + iw[o + 5] * lz;
  vel[o + 5] -= iw[o + 4] * lx + iw[o + 5] * ly + iw[o + 2] * lz;
  o = 6 * b;
  vel[o + 3] += iw[o] * lx + iw[o + 3] * ly + iw[o + 4] * lz;
  vel[o + 4] += iw[o + 3] * lx + iw[o + 1] * ly + iw[o + 5] * lz;
  vel[o + 5] += iw[o + 4] * lx + iw[o + 5] * ly + iw[o + 2] * lz;
}

/**
 * A's lever arm to B's anchor (into raFar): rows between separated anchors
 * (slider, distance) act at B's anchor on both bodies, so the offset between
 * the anchors adds no spurious torque.
 */
function farArm(a: number, b: number): void {
  raFar[0] = pos[3 * b] + rB[0] - pos[3 * a];
  raFar[1] = pos[3 * b + 1] + rB[1] - pos[3 * a + 1];
  raFar[2] = pos[3 * b + 2] + rB[2] - pos[3 * a + 2];
}

/** Unit direction from A's anchor to B's into ld, distance into row. */
function lineDir(a: number, b: number): void {
  const dx = pos[3 * b] + rB[0] - pos[3 * a] - rA[0], dy = pos[3 * b + 1] + rB[1] - pos[3 * a + 1] - rA[1], dz = pos[3 * b + 2] + rB[2] - pos[3 * a + 2] - rA[2];
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (l > 1e-12) { ld[0] = dx / l; ld[1] = dy / l; ld[2] = dz / l; } else { ld[0] = 1; ld[1] = 0; ld[2] = 0; }
  row[0] = l;
}

/** Inverse effective mass of a row along AX acting at B's anchor (A's arm in raFar). */
function lineMass(a: number, b: number): void {
  const ux = AX[0], uy = AX[1], uz = AX[2];
  let k = ux * ux * (mv[3 * a] + mv[3 * b]) + uy * uy * (mv[3 * a + 1] + mv[3 * b + 1]) + uz * uz * (mv[3 * a + 2] + mv[3 * b + 2]);
  const cax = raFar[1] * uz - raFar[2] * uy, cay = raFar[2] * ux - raFar[0] * uz, caz = raFar[0] * uy - raFar[1] * ux;
  const cbx = rB[1] * uz - rB[2] * uy, cby = rB[2] * ux - rB[0] * uz, cbz = rB[0] * uy - rB[1] * ux;
  let o = 6 * a;
  k += cax * (iw[o] * cax + iw[o + 3] * cay + iw[o + 4] * caz) + cay * (iw[o + 3] * cax + iw[o + 1] * cay + iw[o + 5] * caz) + caz * (iw[o + 4] * cax + iw[o + 5] * cay + iw[o + 2] * caz);
  o = 6 * b;
  k += cbx * (iw[o] * cbx + iw[o + 3] * cby + iw[o + 4] * cbz) + cby * (iw[o + 3] * cbx + iw[o + 1] * cby + iw[o + 5] * cbz) + cbz * (iw[o + 4] * cbx + iw[o + 5] * cby + iw[o + 2] * cbz);
  row[0] = k;
}

/** Hinge angle of B's frame about A's x axis, from the y axes. */
function hingeAngle(): void {
  const by = bx[3] * ax[3] + bx[4] * ax[4] + bx[5] * ax[5];
  const bz = bx[3] * ax[6] + bx[4] * ax[7] + bx[5] * ax[8];
  ANG[0] = bz; ANG[1] = by; atan2Into(ANG, 0);
}

function sliderTranslation(a: number, b: number): void {
  const dx = pos[3 * b] + rB[0] - pos[3 * a] - rA[0], dy = pos[3 * b + 1] + rB[1] - pos[3 * a + 1] - rA[1], dz = pos[3 * b + 2] + rB[2] - pos[3 * a + 2] - rA[2];
  row[0] = dx * ax[0] + dy * ax[1] + dz * ax[2];
}

/** Unit swing axis ax × bx into sw. */
function swingAxis(): void {
  const sx = ax[1] * bx[2] - ax[2] * bx[1], sy = ax[2] * bx[0] - ax[0] * bx[2], sz = ax[0] * bx[1] - ax[1] * bx[0];
  const l = Math.sqrt(sx * sx + sy * sy + sz * sz);
  if (l > 0) { sw[0] = sx / l; sw[1] = sy / l; sw[2] = sz / l; } else { sw[0] = ax[3]; sw[1] = ax[4]; sw[2] = ax[5]; }
}

/** Twist of B's frame about its x axis relative to A's frame (swing–twist split). */
function twistAngle(): void {
  quatMulConjA(rel, 0, fA, 0, fB, 0);
  let x = rel[0], wv = rel[3];
  if (wv < 0) { x = -x; wv = -wv; }
  ANG[0] = x; ANG[1] = wv; atan2Into(ANG, 0); ANG[0] *= 2;
}

/** Small-angle rotation error vector of B's frame relative to A's (world), into er. */
function relRotationError(): void {
  quatMulConjA(rel, 0, fA, 0, fB, 0);
  const s = rel[3] < 0 ? -2 : 2;
  const ex = rel[0] * s, ey = rel[1] * s, ez = rel[2] * s;
  er[0] = ax[0] * ex + ax[3] * ey + ax[6] * ez;
  er[1] = ax[1] * ex + ax[4] * ey + ax[7] * ez;
  er[2] = ax[2] * ex + ax[5] * ey + ax[8] * ez;
}

/** Rotates a body by the small rotation vector in ROT. */
const ROT = new Float64Array(3);
function rotateBody(body: number): void {
  const x = ROT[0], y = ROT[1], z = ROT[2];
  // Contact rows track the step's displacement; projections count as motion.
  delta[6 * body + 3] += x; delta[6 * body + 4] += y; delta[6 * body + 5] += z;
  const o = 4 * body;
  const qx = rot[o], qy = rot[o + 1], qz = rot[o + 2], qw = rot[o + 3];
  rot[o] = qx + 0.5 * (x * qw + y * qz - z * qy);
  rot[o + 1] = qy + 0.5 * (y * qw + z * qx - x * qz);
  rot[o + 2] = qz + 0.5 * (z * qw + x * qy - y * qx);
  rot[o + 3] = qw - 0.5 * (x * qx + y * qy + z * qz);
  quatNormalize(rot, o);
}

/** Position projection with angular step IMP: rotates A by −I⁻¹·IMP, B by +I⁻¹·IMP. */
function moveAngular(a: number, b: number): void {
  const lx = IMP[0], ly = IMP[1], lz = IMP[2];
  let o = 6 * a;
  ROT[0] = -(iw[o] * lx + iw[o + 3] * ly + iw[o + 4] * lz); ROT[1] = -(iw[o + 3] * lx + iw[o + 1] * ly + iw[o + 5] * lz); ROT[2] = -(iw[o + 4] * lx + iw[o + 5] * ly + iw[o + 2] * lz);
  rotateBody(a);
  o = 6 * b;
  ROT[0] = iw[o] * lx + iw[o + 3] * ly + iw[o + 4] * lz; ROT[1] = iw[o + 3] * lx + iw[o + 1] * ly + iw[o + 5] * lz; ROT[2] = iw[o + 4] * lx + iw[o + 5] * ly + iw[o + 2] * lz;
  rotateBody(b);
}

/** Linear projection at B's anchor (A's arm ra), optionally coupled to an angular correction. */
function moveLinear(a: number, b: number, ra: Float64Array, impulse: Float64Array = IMP, torque?: Float64Array): void {
  const px = impulse[0], py = impulse[1], pz = impulse[2];
  pos[3 * a] -= mv[3 * a] * px; pos[3 * a + 1] -= mv[3 * a + 1] * py; pos[3 * a + 2] -= mv[3 * a + 2] * pz;
  pos[3 * b] += mv[3 * b] * px; pos[3 * b + 1] += mv[3 * b + 1] * py; pos[3 * b + 2] += mv[3 * b + 2] * pz;
  delta[6 * a] -= mv[3 * a] * px; delta[6 * a + 1] -= mv[3 * a + 1] * py; delta[6 * a + 2] -= mv[3 * a + 2] * pz;
  delta[6 * b] += mv[3 * b] * px; delta[6 * b + 1] += mv[3 * b + 1] * py; delta[6 * b + 2] += mv[3 * b + 2] * pz;
  let tx = ra[1] * pz - ra[2] * py, ty = ra[2] * px - ra[0] * pz, tz = ra[0] * py - ra[1] * px;
  if (torque) { tx += torque[0]; ty += torque[1]; tz += torque[2]; }
  let o = 6 * a;
  ROT[0] = -(iw[o] * tx + iw[o + 3] * ty + iw[o + 4] * tz); ROT[1] = -(iw[o + 3] * tx + iw[o + 1] * ty + iw[o + 5] * tz); ROT[2] = -(iw[o + 4] * tx + iw[o + 5] * ty + iw[o + 2] * tz);
  rotateBody(a);
  tx = rB[1] * pz - rB[2] * py; ty = rB[2] * px - rB[0] * pz; tz = rB[0] * py - rB[1] * px;
  if (torque) { tx += torque[0]; ty += torque[1]; tz += torque[2]; }
  o = 6 * b;
  ROT[0] = iw[o] * tx + iw[o + 3] * ty + iw[o + 4] * tz; ROT[1] = iw[o + 3] * tx + iw[o + 1] * ty + iw[o + 5] * tz; ROT[2] = iw[o + 4] * tx + iw[o + 5] * ty + iw[o + 2] * tz;
  rotateBody(b);
}

// ---- the public joint ----------------------------------------------------------

/**
 * Makes the world's joint store now, empty: for a world that will restore a snapshot with joints taken elsewhere, or a
 * game that does not want the allocation in the middle of play. createJoint makes it when it is missing. Raises
 * `world.snapshotSize` by the store's bytes.
 */
export function prepareJoints(world: World): void { store(world); }

function store(w: World): JointStore {
  return w.joints ?? w._setJoints(new JointStore(w.config.maxJoints, w._split));
}

/**
 * Creates a joint between two different live bodies of `world` (see JointDef; throws otherwise). The first joint of a
 * world makes its joint store, so `world.snapshotSize` grows by the store's bytes.
 */
export function createJoint(world: World, def: JointDef): Joint {
  const a = slotOfBody(world, def.bodyA), b = slotOfBody(world, def.bodyB);
  if (a < 0 || b < 0 || a === b) fail('physics: a joint needs two different live bodies');
  const J = store(world), j = J.create(world, def, a, b);
  const o = new Joint(world, J, J.handle[j], j);
  J._objs[j] = o;
  return o;
}

function slotOfBody(w: World, b: Body): number {
  if (typeof b !== 'object' || b === null) fail(`physics: a joint's bodyA and bodyB take the Body from createBody (or world.staticBody()), not ${typeof b} ${String(b)}`);
  return b.world === w && b.alive ? b.slot : -1;
}

/**
 * A joint from createJoint. It lives until remove() or the removal of one of its bodies; a broken joint lives on. A
 * removed joint reads zeros and ignores writes, and an object never reaches a joint made later in its slot.
 */
export class Joint {
  /** @internal */
  readonly world: World;
  /** The joint's handle, as in joint-break events. */
  readonly id: number;
  /** @internal */
  readonly slot: number;
  /** @internal */
  readonly _J: JointStore;

  /** @internal */
  constructor(world: World, J: JointStore, id: number, slot: number) {
    this.world = world; this.id = id; this.slot = slot; this._J = J;
  }

  /** True while this object's joint lives. */
  get alive(): boolean { const J = this._J; return J._objs[this.slot] === this && J.handle[this.slot] === this.id; }

  /** The first body, or null once the joint is gone. */
  get bodyA(): Body | null { return this.alive ? this.world._objs[this._J.bodyA[this.slot]] : null; }
  /** The second body, or null once the joint is gone. */
  get bodyB(): Body | null { return this.alive ? this.world._objs[this._J.bodyB[this.slot]] : null; }

  /**
   * Drives a hinge (rad/s) or a slider (m/s) towards `speed` with at most `maxForce`: torque in N·m for a hinge,
   * force in N for a slider. `enable` false turns the motor off.
   */
  setMotor(speed: number, maxForce: number, enable = true): void {
    if (this.alive) { this._J.setMotor(this.slot, speed, maxForce, enable); this.wake(); }
  }
  /** Hinge angle limits (rad), slider translation limits (m), or the distance range (m) of a distance joint. */
  setLimits(lower: number, upper: number, enable = true): void {
    if (this.alive) { this._J.setLimits(this.slot, lower, upper, enable); this.wake(); }
  }
  /** Spring stiffness (Hz) and damping ratio; `length` (m) sets the rest length of a distance or spring joint. */
  setSpring(hertz: number, dampingRatio: number, length?: number): void {
    if (this.alive) { this._J.setSpring(this.slot, hertz, dampingRatio, length); this.wake(); }
  }
  /** Hinge angle (rad), slider translation (m), cone-twist twist (rad), or anchor distance (m); 0 once gone. */
  get value(): number { return this.alive ? this._J.value(this.world, this.slot) : 0; }
  /** Peak constraint force of the last fixed step (N); 0 once gone. */
  get force(): number { return this.alive ? this._J.force[2 * this.slot] : 0; }
  /** Peak constraint torque of the last fixed step (N·m); 0 once gone. */
  get torque(): number { return this.alive ? this._J.force[2 * this.slot + 1] : 0; }
  /** True for a live joint that broke (breakForce or breakTorque exceeded); false for an intact or removed one. */
  get broken(): boolean { return this.alive && this._J.isBroken(this.slot); }
  /** Writes the world anchors, A's at out[0..3) and B's at out[3..6), and returns `out`; zeros once gone. */
  anchors<T extends Float64Array | Float32Array | number[]>(out: T): T {
    if (this.alive) this._J.anchors(this.world, this.slot, out);
    else for (let i = 0; i < 6; i++) out[i] = 0;
    return out;
  }
  /** Removes the joint, broken or not, and wakes its bodies. False when it was already gone. */
  remove(): boolean {
    if (!this.alive) return false;
    this._J.destroy(this.world, this.slot);
    return true;
  }

  private wake(): void { const J = this._J; this.world.wake(J.bodyA[this.slot]); this.world.wake(J.bodyB[this.slot]); }
}
