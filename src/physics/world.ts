// The physics world: bodies, colliders, contacts and joints in preallocated
// typed arrays, advanced with a fixed timestep.
//
// One fixed step:
//   1. find new pairs for colliders whose fat boxes moved (broad phase);
//   2. update every contact with an awake body (narrow phase, once per step);
//   3. prepare contact and joint constraints;
//   4. substeps: integrate velocities, warm start, solve (biased), integrate
//      positions, relax (unbiased);
//   5. restitution, store impulses, update transforms and fat boxes;
//   6. continuous collision for fast bodies that asked for it;
//   7. islands: bodies that have rested long enough fall asleep together;
//   8. contact events with the step's impulses.
// Nothing here allocates once the scene exists; every loop runs in index
// order, so equal inputs give bit-identical results (ARCHITECTURE §12).
//
// Handles: bodies, colliders and joints are handed to the game as §15 handles
// (src/core/handle.ts: slot and generation in one small integer). Every public
// method that takes one decodes it with one comparison against the slot's
// live handle and works on the slot; everything inside the module, the step
// included, works on slots only. A handle whose body, collider or joint was
// destroyed is dead: reads answer a fixed value (false, 0, −1, or `out` left
// as it was), writes and removals do nothing, as Scene does with its handles;
// creating something on a dead body throws.

import { assertFiniteArray, fail } from '../core/assert.ts';
import type { EulerOrder } from '../core/math/quat.ts';
import { sin as dsin, cos as dcos } from '../core/math/deterministic-angle.ts';
import { handleSplit, MAX_HANDLE_SLOTS, type HandleSplit } from '../core/handle.ts';
import { AabbTree, PairTable } from './broadphase.ts';
import { resolveConfig, type WorldConfig, type WorldOptions } from './config.ts';
import { Convex } from './convex.ts';
import { EventQueue, EVENT_CONTACT_BEGIN, EVENT_CONTACT_END, EVENT_CONTACT_PERSIST, EVENT_SENSOR_ENTER, EVENT_SENSOR_EXIT } from './events.ts';
import { ManifoldBuilder, NP, NP_FACE_TOL, NP_ID_BASE, NP_SPEC } from './manifold.ts';
import { atan2, invertSym, quatNormalize, quatRotate, quatToMat3, rotateSym } from './math.ts';
import { collideConvexPair } from './narrowphase.ts';
import { ContactSolver, COUNT_NARROW, COUNT_SIZE, P_BAUMGARTE, P_BETA, P_BLEND, P_H, P_HERTZ, P_INVH, P_MAXCORR, P_MAXPUSH, P_REST_THRESHOLD, P_RIGID, P_SLOP, P_TOL, P_UPX, P_UPY, P_UPZ, P_ZETA } from './solver.ts';
import { hashWords, StateRegistry } from './state.ts';
import {
  BF_ALLOW_SLEEP, BF_AWAKE, BF_BULLET, BF_CCD, BF_GYRO, BodyStore, BODY_DYNAMIC, BODY_KINEMATIC, BODY_STATIC,
  CF_EV_BEGIN, CF_EV_END, CF_EV_PERSIST, CF_SENSOR, ColliderStore, COMBINE_AVERAGE, COMBINE_GEOMETRIC, COMBINE_MAX,
  COMBINE_MIN, COMBINE_MULTIPLY, ContactStore, KF_DISABLED, KF_GEOM, KF_REFILTER, KF_SENSOR, KF_TOUCHING,
  LOCK_RX, LOCK_RY, LOCK_RZ, LOCK_TX, LOCK_TY, LOCK_TZ, MS, M_COUNT, M_FX, M_NX, M_POINTS, M_RX, M_TWIST,
  PS, P_ID, P_IMPULSE, P_SEP, P_SPEED, P_TOTAL, P_X,
} from './store.ts';
import { accumulateMass, SHAPE_COMPOUND, SHAPE_CYLINDER, SHAPE_HEIGHTFIELD, SHAPE_HULL, SHAPE_MESH, SHAPE_PLANE, SHAPE_SPHERE, SHAPE_BOX, SHAPE_CAPSULE, type ColliderMaterial, type CombineRule, type Shape } from './shapes.ts';
import type { MeshCollideContext } from './mesh-collide.ts';
import type { JointStore } from './joints.ts';
import { continuousCollision } from './ccd.ts';
import {
  closestPoint, closestPointArgs, overlapAabb, overlapShape, rayArgs, rayCast, rayCastArgs, shapeCast, PointHit, RayHit, ShapeHit,
  type ClosestPointOptions, type OverlapAabbOptions, type OverlapShapeOptions, type QueryFilterOptions, type RayCastOptions, type ShapeCastOptions,
} from './queries.ts';
import type { WaterStore } from './water.ts';

const IDENTITY_ROTATION = [0, 0, 0, 1] as const;
const QUERIES = [rayArgs, rayCastArgs, closestPointArgs] as const;
/** Steps of motion a moving collider's broad-phase box reaches ahead. */
const LOOK_AHEAD = 5;

/**
 * Body flag beside store.ts's BF_ bits: the body was created with gyroscopic: false. BF_GYRO
 * itself is cleared while the tensor is isotropic, so this keeps the user's choice for
 * updateMass when colliders change the tensor later.
 */
const BF_GYRO_OFF = 32;

export type BodyType = 'static' | 'kinematic' | 'dynamic';

/** A collider for `body.addCollider()`: a shape, its pose relative to the body origin, and its material. */
export interface ColliderDef extends ColliderMaterial {
  /** The collider's shape. Triangle meshes, heightfields and half-spaces go on static or kinematic bodies only. */
  shape: Shape;
  /** Offset of the shape from the body origin, x, y, z in the body frame, m. @default [0, 0, 0] */
  position?: ArrayLike<number>;
  /** Turn of the shape in the body frame, a unit quaternion x, y, z, w. @default [0, 0, 0, 1] */
  quaternion?: ArrayLike<number>;
  /** Contact events the collider reports; persist events come only when asked for here or by the world's persistEvents. @default { begin: true, end: true } */
  events?: { begin?: boolean; persist?: boolean; end?: boolean };
}

/**
 * What `world.createBody()` takes. Lengths in metres, angles in radians. With `shape`, the body gets its first collider
 * (one per child of a compound), made from the material fields here.
 */
export interface BodyDef extends ColliderMaterial {
  /** 'dynamic' moves by forces and contacts, 'kinematic' along its velocity only, 'static' not at all. @default 'dynamic' */
  type?: BodyType;
  /** World position of the body origin, x, y, z, m. @default [0, 0, 0] */
  position?: ArrayLike<number>;
  /** Angles x, y, z in radians, applied in `order`; a fourth number (an old quaternion) throws. Give this or `quaternion`. @default [0, 0, 0, 'XYZ'] */
  rotation?: readonly [number, number, number, EulerOrder?];
  /** Turn as a quaternion x, y, z, w, normalised; the zero quaternion throws. @default [0, 0, 0, 1] */
  quaternion?: ArrayLike<number>;
  /** Shape of the first collider. A compound shape makes one collider per child. */
  shape?: Shape;
  /** Offset of `shape` from the body origin in the body frame, m. @default [0, 0, 0] */
  shapePosition?: ArrayLike<number>;
  /** Turn of `shape` in the body frame, a unit quaternion. @default [0, 0, 0, 1] */
  shapeQuaternion?: ArrayLike<number>;
  /** Contact events the first colliders report. @default { begin: true, end: true } */
  events?: { begin?: boolean; persist?: boolean; end?: boolean };
  /** Linear velocity x, y, z, m/s; ignored for a static body. @default [0, 0, 0] */
  velocity?: ArrayLike<number>;
  /** Angular velocity x, y, z, rad/s; ignored for a static body. @default [0, 0, 0] */
  angularVelocity?: ArrayLike<number>;
  /** Linear damping, 1/s, 0 or more. @default 0 */
  linearDamping?: number;
  /** Angular damping, 1/s, 0 or more. @default 0 */
  angularDamping?: number;
  /** Multiplies the world's gravity for this body; 0 floats, negative rises. @default 1 */
  gravityScale?: number;
  /** Slices of the footprint for buoyancy on curved water surfaces, an integer from 1 to 4. @default 1 */
  buoyancySlices?: number;
  /**
   * Mass, kg; above 0 it overrides shapes and density and the inertia scales with it, 0 or less is ignored, a value
   * that is not finite throws.
   *
   * @default from the shapes and density
   */
  mass?: number;
  /** Centre of mass x, y, z in the body frame, m; the body turns about it. @default the shapes' centroid */
  centerOfMass?: ArrayLike<number>;
  /** LOCK_* bits: world axes the body cannot move along or turn about. @default 0 */
  locks?: number;
  /** Keeps the body in one plane: 'xy' locks z movement and x and y turns, and so on. @default none */
  planar?: 'xy' | 'xz' | 'yz';
  /** Whether the body may fall asleep. @default true */
  allowSleep?: boolean;
  /** Whether a dynamic or kinematic body starts awake. @default true */
  awake?: boolean;
  /** Continuous collision, so a small fast body does not pass through thin ones. @default false */
  ccd?: boolean;
  /** Keeps world angular momentum when the body turns (the gyroscopic effect). @default true */
  gyroscopic?: boolean;
  /** Speed below which the body gathers sleep time, m/s. @default the world's sleepThreshold */
  sleepThreshold?: number;
}

/** Phases of a fixed step, as indices into World.timings. */
export const PHASE_BROAD = 0, PHASE_NARROW = 1, PHASE_SOLVER = 2, PHASE_POSITIONS = 3, PHASE_EVENTS = 4, PHASE_ISLANDS = 5, PHASE_SLEEP = 6, PHASE_COUNT = 7;
export const PHASE_NAMES = ['broad phase', 'narrow phase', 'solver', 'positions', 'events', 'islands', 'sleeping'];

function gMag(g: Float64Array): number {
  return Math.max(Math.sqrt(g[0] * g[0] + g[1] * g[1] + g[2] * g[2]), 1);
}

const COMBINE_EXPLICIT = 0x80;
const COMBINE_RULES: Record<CombineRule, number> = { average: COMBINE_AVERAGE, min: COMBINE_MIN, max: COMBINE_MAX, multiply: COMBINE_MULTIPLY, geometric: COMBINE_GEOMETRIC };

/**
 * Combines two colliders' material values into out[o]. Explicit rules outrank
 * defaults. Two explicit rules keep their existing precedence. Doubles passed to or
 * returned from a call V8 does not inline are boxed.
 */
function combineInto(out: Float64Array, o: number, src: Float64Array, rules: Uint8Array, a: number, b: number): void {
  const x = src[a], y = src[b];
  const r = rules[a] > rules[b] ? rules[a] : rules[b];
  let v: number;
  switch (r & (COMBINE_EXPLICIT - 1)) {
    case COMBINE_MIN: v = x < y ? x : y; break;
    case COMBINE_MAX: v = x > y ? x : y; break;
    case COMBINE_MULTIPLY: v = x * y; break;
    case COMBINE_GEOMETRIC: v = Math.sqrt(x * y); break;
    default: v = 0.5 * (x + y);
  }
  out[o] = v;
}

function checkColliderShape(type: number, shape: Shape): void {
  if (shape.isStaticOnly && type === BODY_DYNAMIC) fail(`physics: ${shape.kind} shapes can only be used on static or kinematic bodies`);
}

// Scalar state kept in a registered array so snapshots capture it.
const S_ACC = 0, S_TIME = 1, S_STEPS = 2, S_ALPHA = 3, S_STATIC_ANCHOR = 4;

export interface WorldStats {
  bodies: number;
  awakeBodies: number;
  colliders: number;
  contacts: number;
  manifolds: number;
  constraints: number;
  joints: number;
  /** Pairs or manifolds dropped because a capacity was reached (cumulative). */
  overflow: number;
  /** Fixed steps run by the last step(dt). */
  steps: number;
  /** Times a body, collider or joint slot's handle generation wrapped (from generationLimit back to 1) since the world was created. */
  generationWraps: number;
}

// The dispatch cursor belongs to the queue. A standalone EventQueue has no listeners.
class WorldEvents extends EventQueue {
  dispatched = 0;
  inListener = false;

  override clear(): void {
    if (this.inListener) notInListener('events.clear');
    super.clear();
    this.dispatched = 0;
  }
}

export class World {
  readonly config: WorldConfig;
  readonly state = new StateRegistry();
  /**
   * Reuses of one body, collider or joint slot before its handles repeat
   * (src/core/handle.ts): a handle kept across that many destroys of its slot
   * names whatever lives there then. Set by the largest of maxBodies,
   * maxColliders and maxJoints: 131 071 with the defaults.
   */
  readonly generationLimit: number;
  /** Low bits of a handle: its slot. */
  private readonly slotMask: number;
  readonly bodies: BodyStore;
  readonly colliders: ColliderStore;
  readonly contacts: ContactStore;
  readonly staticTree: AabbTree;
  readonly movingTree: AabbTree;
  readonly pairs: PairTable;
  /**
   * The joint store, made by the first createJoint(world, …) or by prepareJoints(world); null before. A world
   * without joints never downloads or runs the joint code.
   */
  readonly joints: JointStore | null = null;
  /** @internal The handle split of bodies, colliders and joints, for the joint store made later. */
  readonly _split: HandleSplit;
  readonly events: EventQueue;
  /**
   * The water store, made by the first createWaterVolume(world, …) or by prepareWater(world); null before. A world
   * without water never downloads or runs the buoyancy code.
   */
  readonly waters: WaterStore | null = null;
  private readonly waterVelocity = new Float64Array(6);
  private readonly proxyBounds = new Float64Array(6);
  readonly shapes: Shape[] = [];
  private readonly shapeIds = new Map<Shape, number>();
  private readonly scalars: Float64Array;
  private readonly moveBuf: Int32Array;
  private readonly moveMeta: Int32Array;
  private readonly overflowCount: Int32Array;

  // Scratch, rebuilt every step.
  private readonly solver: ContactSolver;
  private readonly awake: Int32Array;
  private awakeCount = 0;
  private manifoldList: Int32Array;

  private readonly queryBuf: Int32Array;
  private readonly uf: Int32Array;
  private readonly ufSleep: Float64Array;
  private readonly ufFlags: Uint8Array;
  readonly proxyA = new Convex();
  readonly proxyB = new Convex();
  private readonly builder = new ManifoldBuilder();
  private readonly emptyBuilder = new ManifoldBuilder();
  private readonly meshCtx: MeshCollideContext;
  private readonly massAcc = new Float64Array(10);
  private readonly invM = new Float64Array(9);
  private readonly tmp = new Float64Array(16);
  private lastSteps = 0;
  private readonly hashViews: Uint32Array[];

  constructor(options: WorldOptions = {}) {
    const cfg = this.config = resolveConfig(options);
    const reg = this.state;
    // One split for the three kinds of handle. Slots start at 0 (slot order is
    // the step's iteration order, and hash() and writeTransforms read slots),
    // so the split is that of the largest slot index.
    const most = Math.max(cfg.maxBodies, cfg.maxColliders, cfg.maxJoints);
    if (!(most <= MAX_HANDLE_SLOTS + 1)) fail(`physics: maxBodies, maxColliders and maxJoints are at most ${MAX_HANDLE_SLOTS + 1} (24 slot bits of a handle), got ${most}`);
    const split = this._split = handleSplit(most > 1 ? most - 1 : 1);
    this.slotMask = (1 << split.slotBits) - 1;
    this.generationLimit = split.genLimit;
    this.scalars = reg.f64(8);
    this.bodies = new BodyStore(reg, cfg.maxBodies, split);
    this.colliders = new ColliderStore(reg, cfg.maxColliders, split);
    this.contacts = new ContactStore(reg, cfg.maxContacts, cfg.maxManifolds);
    this.staticTree = new AabbTree(reg, cfg.maxColliders * 2);
    this.movingTree = new AabbTree(reg, cfg.maxColliders * 2);
    this.pairs = new PairTable(reg, cfg.maxContacts);
    this.moveBuf = reg.i32(cfg.maxColliders);
    this.moveMeta = reg.i32(1);
    this.overflowCount = reg.i32(1);
    this.events = this.queue = new WorldEvents(cfg.maxEvents);
    this._objs = new Array<Body | null>(cfg.maxBodies).fill(null);
    this.solver = new ContactSolver(cfg.maxManifolds);

    this.awake = new Int32Array(cfg.maxBodies);
    this.manifoldList = new Int32Array(cfg.maxManifolds);
    this.queryBuf = new Int32Array(Math.max(1024, cfg.maxColliders));
    this.uf = new Int32Array(cfg.maxBodies);
    this.corr = new Float64Array(6 * cfg.maxBodies);
    this.activeA = new Uint8Array(cfg.maxBodies);
    this.corrMax = new Float64Array(cfg.maxBodies);
    this.pushed = new Uint8Array(cfg.maxBodies);
    this.solver.pushMark = this.pushed;
    this.solver.massOf = this.bodies.mass;
    this.solver.work = this.counters;
    this.activeB = new Uint8Array(cfg.maxBodies);
    this.ufSleep = new Float64Array(cfg.maxBodies);
    this.ufFlags = new Uint8Array(cfg.maxBodies);
    this.meshCtx = { proxy: new Convex(), builders: [new ManifoldBuilder(), new ManifoldBuilder(), new ManifoldBuilder(), new ManifoldBuilder()], count: 0, triangles: new Int32Array(4096) };
    const B = this.bodies;
    this.hashViews = [
      new Uint32Array(B.pos.buffer), new Uint32Array(B.rot.buffer), new Uint32Array(B.vel.buffer), new Uint32Array(this.scalars.buffer),
    ];
  }

  // ---- shapes -----------------------------------------------------------------

  private shapeId(s: Shape): number {
    let id = this.shapeIds.get(s);
    if (id === undefined) { id = this.shapes.length; this.shapes.push(s); this.shapeIds.set(s, id); }
    return id;
  }

  // ---- bodies -----------------------------------------------------------------

  /** @internal */
  _createBody(def: BodyDef = {}): number {
    // development only {
    const old = def as { linearVelocity?: unknown; shapeRotation?: unknown; bodyUserData?: unknown };
    if (old.linearVelocity !== undefined) fail('physics: createBody takes velocity: [x, y, z], not linearVelocity');
    if (old.shapeRotation !== undefined) fail('physics: createBody takes shapeQuaternion: [x, y, z, w], not shapeRotation');
    if (old.bodyUserData !== undefined) fail('physics: createBody has no bodyUserData; set body.userData on the body it returns');
    // } development only
    // Fail at creation, not in the step: one NaN would spread through every body it touches.
    if (def.position) assertFiniteArray(def.position, 3, 'physics: createBody position');
    const t = this.tmp, r = def.rotation, q0 = def.quaternion;
    if (r) {
      // A fourth number is a quaternion written in the old form; silently reading it as angles would turn the body.
      if (typeof r[3] === 'number') fail('physics: createBody rotation is angles in radians, [x, y, z] or [x, y, z, order]; pass a quaternion as quaternion: [x, y, z, w]');
      assertFiniteArray(r as unknown as ArrayLike<number>, 3, 'physics: createBody rotation');
      eulerQuat(t, r[0], r[1], r[2], r[3] ?? 'XYZ');
    } else if (q0) {
      assertFiniteArray(q0, 4, 'physics: createBody quaternion');
      if (!(q0[0] * q0[0] + q0[1] * q0[1] + q0[2] * q0[2] + q0[3] * q0[3] > 0)) fail('physics: createBody quaternion is the zero quaternion');
      t[0] = q0[0]; t[1] = q0[1]; t[2] = q0[2]; t[3] = q0[3];
    } else { t[0] = 0; t[1] = 0; t[2] = 0; t[3] = 1; }
    if (def.velocity) assertFiniteArray(def.velocity, 3, 'physics: createBody velocity');
    if (def.angularVelocity) assertFiniteArray(def.angularVelocity, 3, 'physics: createBody angularVelocity');
    if (def.mass !== undefined && !Number.isFinite(def.mass)) fail(`physics: createBody mass must be finite, got ${def.mass}`);
    const slices = def.buoyancySlices ?? 1;
    if (!Number.isInteger(slices) || slices < 1 || slices > 4) fail('physics: buoyancySlices must be an integer from 1 to 4');
    const B = this.bodies;
    const type = def.type === 'static' ? BODY_STATIC : def.type === 'kinematic' ? BODY_KINEMATIC : BODY_DYNAMIC;
    const shape = def.shape, children = shape?.children;
    // Check the whole compound before consuming either kind of slot.
    if (shape && B.count < B.capacity) {
      const C = this.colliders, available = C.capacity - C.count, count = children?.length ?? 1;
      for (let i = 0; i < count; i++) {
        checkColliderShape(type, children?.[i].shape ?? shape);
        if (i >= available) fail(`physics: collider capacity ${C.capacity} reached; raise maxColliders`);
      }
    }
    const b = B.alloc();
    this.bodies.slices[b] = slices;
    B.type[b] = type;
    let flags = 0;
    if (def.allowSleep !== false) flags |= BF_ALLOW_SLEEP;
    if (type !== BODY_STATIC && def.awake !== false) flags |= BF_AWAKE;
    if (def.ccd) flags |= BF_CCD | BF_BULLET;
    if (def.gyroscopic !== false) flags |= BF_GYRO; else flags |= BF_GYRO_OFF;
    B.flags[b] = flags;
    let locks = def.locks ?? 0;
    if (def.planar === 'xy') locks |= LOCK_TZ | LOCK_RX | LOCK_RY;
    else if (def.planar === 'xz') locks |= LOCK_TY | LOCK_RX | LOCK_RZ;
    else if (def.planar === 'yz') locks |= LOCK_TX | LOCK_RY | LOCK_RZ;
    B.locks[b] = locks;
    const p = def.position ?? [0, 0, 0];
    quatNormalize(t, 0);
    B.rot[4 * b] = t[0]; B.rot[4 * b + 1] = t[1]; B.rot[4 * b + 2] = t[2]; B.rot[4 * b + 3] = t[3];
    B.pos[3 * b] = p[0]; B.pos[3 * b + 1] = p[1]; B.pos[3 * b + 2] = p[2];
    B.localCom[3 * b] = 0; B.localCom[3 * b + 1] = 0; B.localCom[3 * b + 2] = 0;
    for (let i = 0; i < 6; i++) { B.vel[6 * b + i] = 0; B.force[6 * b + i] = 0; }
    if (type !== BODY_STATIC) {
      const lv = def.velocity, av = def.angularVelocity;
      if (lv) { B.vel[6 * b] = lv[0]; B.vel[6 * b + 1] = lv[1]; B.vel[6 * b + 2] = lv[2]; }
      if (av) { B.vel[6 * b + 3] = av[0]; B.vel[6 * b + 4] = av[1]; B.vel[6 * b + 5] = av[2]; }
    }
    B.linearDamping[b] = def.linearDamping ?? 0;
    B.angularDamping[b] = def.angularDamping ?? 0;
    B.gravityScale[b] = def.gravityScale ?? 1;
    B.sleepThreshold[b] = def.sleepThreshold ?? this.config.sleepThreshold;
    B.sleepTime[b] = 0; B.blockedTime[b] = 0;
    B.colliderHead[b] = -1; B.contactHead[b] = -1; B.jointHead[b] = -1;
    B.islandRoot[b] = -1; B.islandNext[b] = -1; B.islandHead[b] = -1;
    B.mass[b] = 0; B.invMass[b] = 0;
    B.spec[b] = 0;
    B.massOverride[2 * b] = def.mass !== undefined && def.mass > 0 ? def.mass : 0;
    B.massOverride[2 * b + 1] = def.centerOfMass ? 1 : 0;
    if (def.centerOfMass) { B.comOverride[3 * b] = def.centerOfMass[0]; B.comOverride[3 * b + 1] = def.centerOfMass[1]; B.comOverride[3 * b + 2] = def.centerOfMass[2]; }
    if (children) {
      for (const child of children) this.addColliderInternal(b, child.shape, { ...def, ...child }, child.position, child.quaternion);
    } else if (shape) this.addColliderInternal(b, shape, def, def.shapePosition, def.shapeQuaternion);
    this.updateMass(b);
    this.applyLockVelocity(b);
    B.prevPos[3 * b] = B.pos[3 * b]; B.prevPos[3 * b + 1] = B.pos[3 * b + 1]; B.prevPos[3 * b + 2] = B.pos[3 * b + 2];
    for (let i = 0; i < 4; i++) B.prevRot[4 * b + i] = B.rot[4 * b + i];
    this.syncBodyColliders(b, true);
    this.adopt(b);
    return B.handle[b];
  }

  /**
   * Creates a body and returns its object. The object is the body's for as long as the body lives (`alive`); see
   * restore() for what a snapshot does to it.
   */
  createBody(def: BodyDef = {}): Body {
    return this._objs[this._createBody(def) & this.slotMask]!;
  }

  /** The object of a live body handle (from events, queries or writeTransforms), or null. */
  body(handle: number): Body | null {
    const s = this.slotOf(handle);
    return s < 0 ? null : this._objs[s];
  }

  // ---- body objects ----------------------------------------------------------------

  /** @internal Body object of each slot: the current owner, kept after the body dies until the slot is reused. */
  readonly _objs: (Body | null)[];
  /**
   * The object of every slot when each snapshot was taken, by the snapshot's buffer, so that restore() gives back the
   * objects the game holds. Keyed weakly by the buffer: it goes with the buffer, and a copied buffer finds none.
   */
  private readonly snapObjs = new WeakMap<Uint8Array, (Body | null)[]>();
  /** Set by the first listener: until then the step does no listener work. */
  private listened = false;
  private readonly queue: WorldEvents;
  private readonly hit = new ContactHitRecord();

  private adopt(b: number): void {
    this._objs[b] = new Body(this, this.bodies.handle[b], b);
  }

  /** @internal */
  _listen(): void { this.listened = true; }

  /** Hands the contact and sensor events of the last fixed step to the bodies' listeners, both sides of each. */
  private dispatchContacts(): void {
    const E = this.events, objs = this._objs, mask = this.slotMask, H = this.bodies.handle;
    // Removing a body can append end events while the queue is being delivered.
    for (let i = this.queue.dispatched; i < E.count; i++) {
      const t = E.type[i], k = t < LISTENED.length ? LISTENED[t] : -1;
      if (k < 0) continue;
      const ha = E.bodyA[i], hb = E.bodyB[i];
      const a = objs[ha & mask], b = objs[hb & mask];
      // The object that owns each body now; none when the body died since the event was raised.
      const oa = a !== null && a.id === ha && H[a.slot] === ha ? a : null;
      const ob = b !== null && b.id === hb && H[b.slot] === hb ? b : null;
      if (oa !== null && oa._on !== null && oa._on[k] !== null) this.emit(oa, ob, i, 1, k);
      // A listener of A may have removed B, or A itself: B hears only while it lives, and an A gone since is null.
      if (ob !== null && ob._on !== null && ob._on[k] !== null && H[ob.slot] === hb) this.emit(ob, H[ha & mask] === ha ? oa : null, i, -1, k);
    }
  }

  private emit(self: Body, other: Body | null, i: number, sign: number, k: number): void {
    const E = this.events, h = this.hit;
    h.other = other; h.speed = E.speed[i]; h.impulse = E.impulse[i];
    h.point.x = E.point[3 * i]; h.point.y = E.point[3 * i + 1]; h.point.z = E.point[3 * i + 2];
    h.normal.x = sign * E.normal[3 * i]; h.normal.y = sign * E.normal[3 * i + 1]; h.normal.z = sign * E.normal[3 * i + 2];
    const list = self._on![k]!;
    for (let j = 0; j < list.length; j++) {
      list[j](h);
      // The callback can remove either body and immediately reuse its slot.
      if (j + 1 < list.length) {
        if (!self.alive) return;
        if (other !== null && !other.alive) h.other = null;
      }
    }
  }

  /** @internal Sets origin and, when `rotate`, the rotation of the body in slot b: setTransform's work, without arrays. */
  _setPose(b: number, x: number, y: number, z: number, rotate: boolean, qx: number, qy: number, qz: number, qw: number): void {
    const B = this.bodies;
    if (rotate) {
      const t = this.tmp;
      t[0] = qx; t[1] = qy; t[2] = qz; t[3] = qw;
      quatNormalize(t, 0);
      for (let i = 0; i < 4; i++) B.rot[4 * b + i] = t[i];
    }
    this.setOrigin(b, x, y, z);
    for (let i = 0; i < 3; i++) B.prevPos[3 * b + i] = B.pos[3 * b + i];
    for (let i = 0; i < 4; i++) B.prevRot[4 * b + i] = B.rot[4 * b + i];
    this.syncBodyColliders(b, true);
    this.wake(b);
    if (B.type[b] === BODY_STATIC) this.wakeTouching(b);
  }

  /**
   * Removes the body with its colliders, contacts and joints (joints are
   * destroyed with it, not broken: their handles die too) and wakes what
   * rested on it. Its handle, and its colliders' and joints' handles, are dead
   * from this call on. For a live slot; Body.remove() checks.
   * @internal
   */
  _destroyBody(b: number): void {
    const B = this.bodies;
    if (this.waters !== null && this.waters.count > 0) this.waters.removeBody(b, B.handle[b], this.events);
    this.wake(b);
    if (this.joints !== null) this.joints.destroyBodyJoints(this, b);
    // Whatever rested on it must start moving (a static or sleeping support may vanish).
    for (let e = B.contactHead[b]; e >= 0; e = this.contacts.edgeNext[e]) {
      const k = e >> 1, o = this.contacts.bodyA[k] === b ? this.contacts.bodyB[k] : this.contacts.bodyA[k];
      if (B.type[o] === BODY_DYNAMIC) this.wake(o);
    }
    // Contacts first (they reference colliders), then colliders.
    while (B.contactHead[b] >= 0) this.destroyContact(B.contactHead[b] >> 1, true);
    let c = B.colliderHead[b];
    while (c >= 0) {
      const next = this.colliders.next[c];
      this.destroyColliderProxy(c);
      this.colliders.free(c);
      c = next;
    }
    B.colliderHead[b] = -1;
    this.removeFromIsland(b);
    for (let i = 0; i < 3; i++) B.invMassVec[3 * b + i] = 0;
    for (let i = 0; i < 6; i++) B.invInertiaWorld[6 * b + i] = 0;
    B.free(b);
  }

  // ---- handles ------------------------------------------------------------------

  /** @internal Sets the water store; prepareWater(world) makes it. */
  _setWaters(W: WaterStore): WaterStore { (this as { waters: WaterStore | null }).waters = W; return W; }

  /**
   * Slot of a live body handle, or −1: where writeTransforms puts the body
   * (offset + slot · stride) and the index of the body's entries in the
   * `bodies` store. A fresh world hands out slots 0, 1, 2 … in creation order;
   * a destroyed body's slot is reused by the next createBody.
   */
  slotOf(body: number): number {
    const s = body & this.slotMask;
    return body > 0 && s < this.bodies.high && this.bodies.handle[s] === body ? s : -1;
  }
  /** Slot of a live collider handle in the `colliders` store, or −1. */
  colliderSlotOf(collider: number): number {
    const s = collider & this.slotMask;
    return collider > 0 && s < this.colliders.high && this.colliders.handle[s] === collider ? s : -1;
  }
  /** The body a live collider id (from events, hits and overlaps) belongs to, or null. */
  colliderBody(collider: number): Body | null {
    const c = this.colliderSlotOf(collider);
    return c < 0 ? null : this._objs[this.colliders.body[c]];
  }

  /** @internal Adds a collider to the body in live slot b and returns its id. */
  _addCollider(b: number, def: ColliderDef): number {
    // development only {
    if ((def as { rotation?: unknown }).rotation !== undefined) fail('physics: a collider takes quaternion: [x, y, z, w], not rotation');
    // } development only
    const shape = def.shape;
    if (shape.type === SHAPE_COMPOUND) fail('physics: add compound children one by one or pass the compound to createBody');
    checkColliderShape(this.bodies.type[b], shape);
    const c = this.addColliderInternal(b, shape, def, def.position, def.quaternion);
    this.updateMass(b, true);
    this.syncBodyColliders(b, true);
    this.wake(b);
    return this.colliders.handle[c];
  }

  private addColliderInternal(b: number, shape: Shape, def: ColliderMaterial & { events?: ColliderDef['events'] }, position: ArrayLike<number> | undefined, rotation: ArrayLike<number> | undefined): number {
    const B = this.bodies, C = this.colliders;
    const c = C.alloc();
    C.body[c] = b;
    C.shape[c] = this.shapeId(shape);
    C.next[c] = B.colliderHead[b];
    B.colliderHead[b] = c;
    const p = position ?? [0, 0, 0], q = rotation ?? [0, 0, 0, 1];
    C.localPos[3 * c] = p[0]; C.localPos[3 * c + 1] = p[1]; C.localPos[3 * c + 2] = p[2];
    const t = this.tmp;
    t[0] = q[0]; t[1] = q[1]; t[2] = q[2]; t[3] = q[3];
    quatNormalize(t, 0);
    for (let i = 0; i < 4; i++) C.localRot[4 * c + i] = t[i];
    C.friction[c] = def.friction ?? 0.6;
    C.restitution[c] = def.restitution ?? 0;
    C.rolling[c] = def.rollingResistance ?? 0;
    C.spinning[c] = def.spinningResistance ?? 0;
    C.density[c] = def.density ?? 1000;
    const friction = def.frictionCombine, restitution = def.restitutionCombine;
    C.frictionRule[c] = friction === undefined ? COMBINE_GEOMETRIC : COMBINE_RULES[friction] | COMBINE_EXPLICIT;
    C.restitutionRule[c] = restitution === undefined ? COMBINE_MAX : COMBINE_RULES[restitution] | COMBINE_EXPLICIT;
    C.category[c] = (def.category ?? 1) >>> 0;
    C.mask[c] = (def.mask ?? 0xffffffff) >>> 0;
    C.group[c] = def.group ?? 0;
    let f = def.sensor ? CF_SENSOR : 0;
    const ev = def.events;
    if (!ev || ev.begin !== false) f |= CF_EV_BEGIN;
    if (!ev || ev.end !== false) f |= CF_EV_END;
    if (ev && ev.persist) f |= CF_EV_PERSIST;
    C.flags[c] = f;
    C.userData[c] = def.userData ?? 0;
    C.proxy[c] = -1;
    C.tree[c] = B.type[b] === BODY_STATIC ? 0 : 1;
    return c;
  }

  /** @internal Removes a collider; its id is dead from this call on. False (nothing done) for a dead id. */
  _removeCollider(collider: number): boolean {
    const c = this.colliderSlotOf(collider);
    if (c < 0) return false;
    const b = this.colliders.body[c];
    this.wake(b);
    this.detachCollider(b, c);
    this.updateMass(b, true);
    this.syncBodyColliders(b, true);
    return true;
  }

  /**
   * @internal _removeCollider for every id of `ids` that is a live collider of the body in slot b, in their order, with
   * one mass update and one refresh of the boxes after the last. Returns how many it removed.
   */
  _removeColliders(b: number, ids: Iterable<number>): number {
    // Read whole, then looked up: an iterable may change the body while it is read, and a slot it frees is taken anew.
    // One that throws leaves the body as it was, and an id given twice counts once.
    const taken = new Set<number>();
    for (const id of Array.from(ids)) {
      const c = this.colliderSlotOf(id);
      if (c >= 0 && this.colliders.body[c] === b) taken.add(c);
    }
    if (taken.size === 0) return 0;
    this.wake(b);
    for (const c of taken) this.detachCollider(b, c);
    this.updateMass(b, true);
    this.syncBodyColliders(b, true);
    return taken.size;
  }

  /** Takes collider slot c of body b out with its contacts and proxy; the body's mass and boxes are the caller's. */
  private detachCollider(b: number, c: number): void {
    const C = this.colliders, B = this.bodies;
    // Destroy contacts that use this collider.
    for (let e = B.contactHead[b]; e >= 0;) {
      const k = e >> 1;
      const next = this.contacts.edgeNext[e];
      if (this.contacts.colliderA[k] === c || this.contacts.colliderB[k] === c) {
        const o = this.contacts.bodyA[k] === b ? this.contacts.bodyB[k] : this.contacts.bodyA[k];
        if (B.type[o] === BODY_DYNAMIC) this.wake(o);
        this.destroyContact(k, true);
        e = B.contactHead[b];
        continue;
      }
      e = next;
    }
    // Unlink from the body list.
    let prev = -1;
    for (let i = B.colliderHead[b]; i >= 0; i = C.next[i]) {
      if (i === c) { if (prev < 0) B.colliderHead[b] = C.next[i]; else C.next[prev] = C.next[i]; break; }
      prev = i;
    }
    this.destroyColliderProxy(c);
    C.free(c);
  }

  private destroyColliderProxy(c: number): void {
    const C = this.colliders;
    const p = C.proxy[c];
    if (p >= 0) {
      (C.tree[c] === 0 ? this.staticTree : this.movingTree).destroyProxy(p);
      C.proxy[c] = -1;
    }
    if (C.moved[c]) {
      // Remove from the move buffer, keeping order.
      const n = this.moveMeta[0];
      let w = 0;
      for (let i = 0; i < n; i++) { const x = this.moveBuf[i]; if (x !== c) this.moveBuf[w++] = x; }
      this.moveMeta[0] = w;
      C.moved[c] = 0;
    }
  }

  /**
   * Recomputes mass, centre of mass and inertia from the colliders, keeping the body origin fixed. With `inPlay` the body
   * goes on as it moved: its velocity becomes that of the point the centre of mass moved to, and the pose that
   * interpolation starts from keeps its origin too.
   */
  private updateMass(b: number, inPlay = false): void {
    const B = this.bodies, C = this.colliders;
    // Origin before the change.
    const t = this.tmp;
    this.originOf(b, t, 0);
    const ox = t[0], oy = t[1], oz = t[2];
    const acc = this.massAcc;
    acc.fill(0);
    const dynamic = B.type[b] === BODY_DYNAMIC;
    let extent = 0, thick = Infinity;
    if (dynamic) {
      for (let c = B.colliderHead[b]; c >= 0; c = C.next[c]) {
        if (C.flags[c] & CF_SENSOR) continue;
        accumulateMass(acc, this.shapes[C.shape[c]], C.density[c], C.localPos, 3 * c, C.localRot, 4 * c);
      }
    }
    let m = acc[0];
    let cx = 0, cy = 0, cz = 0;
    const I = B.inertia, o6 = 6 * b;
    if (dynamic) {
      if (m > 0) { cx = acc[1] / m; cy = acc[2] / m; cz = acc[3] / m; }
      // Inertia about the true centroid: moving it from the origin subtracts m·(|c|²·1 − c·cᵀ),
      // which only holds for the centroid itself.
      let ixx = acc[4] - m * (cy * cy + cz * cz), iyy = acc[5] - m * (cx * cx + cz * cz), izz = acc[6] - m * (cx * cx + cy * cy);
      let ixy = acc[7] + m * cx * cy, ixz = acc[8] + m * cx * cz, iyz = acc[9] + m * cy * cz;
      if (B.massOverride[2 * b + 1] === 1) {
        // The body turns about the overridden centre, so its inertia is about that point: the
        // parallel axis from the centroid adds m·(|d|²·1 − d·dᵀ). In exact arithmetic the tensor
        // stays positive definite wherever the point is; in doubles the m·|d|² terms swamp the
        // centroidal ones, and the inverse along the arm loses about 2⁻⁵²·|d|²/r² of its value,
        // r the body's size. Measured on a sphere: within 1e-3 up to 3e6 radii, off by up to 80%
        // between 1e7 and 1e8, and from about 1e8 radii the determinant is gone, so invertSym
        // stores a zero inverse (nothing changes the body's spin any more) or the inverse comes
        // out indefinite along the arm (an impulse turns the body the wrong way).
        const px = B.comOverride[3 * b], py = B.comOverride[3 * b + 1], pz = B.comOverride[3 * b + 2];
        const dx = px - cx, dy = py - cy, dz = pz - cz;
        ixx += m * (dy * dy + dz * dz); iyy += m * (dx * dx + dz * dz); izz += m * (dx * dx + dy * dy);
        ixy -= m * dx * dy; ixz -= m * dx * dz; iyz -= m * dy * dz;
        cx = px; cy = py; cz = pz;
      }
      if (!(m > 0)) {
        // No volume: unit mass, unit-sphere inertia.
        m = 1; ixx = iyy = izz = 0.4; ixy = ixz = iyz = 0;
      }
      const mo = B.massOverride[2 * b];
      if (mo > 0) {
        const s = mo / m;
        m = mo; ixx *= s; iyy *= s; izz *= s; ixy *= s; ixz *= s; iyz *= s;
      }
      B.mass[b] = m; B.invMass[b] = 1 / m;
      I[o6] = ixx; I[o6 + 1] = iyy; I[o6 + 2] = izz; I[o6 + 3] = ixy; I[o6 + 4] = ixz; I[o6 + 5] = iyz;
      invertSym(B.invInertia, o6, I, o6);
      // development only {
      // For physical moments a ≤ b ≤ c we have c ≤ a + b. Near c/a = 1e12,
      // b and c differ by at most one part in 1e12. Compare a with half the
      // trace divided by the limit using the sign of the shifted determinant.
      const limit = 1e12, shift = (ixx + iyy + izz) / (2 * limit + 1);
      const xx = ixx - shift, yy = iyy - shift, zz = izz - shift;
      const extreme = ixy === 0 && ixz === 0 && iyz === 0
        ? Math.max(ixx, iyy, izz) > limit * Math.min(ixx, iyy, izz)
        : xx * (yy * zz - iyz * iyz) + ixy * (ixz * iyz - ixy * zz) + ixz * (ixy * iyz - ixz * yy) < 0;
      if (extreme) console.warn('zorza: principal moments of inertia differ by more than 1e12. Angular impulses can give unreliable results. Check the shape dimensions and centerOfMass.');
      // } development only
      const iso = Math.abs(ixx - iyy) <= 1e-9 * ixx && Math.abs(ixx - izz) <= 1e-9 * ixx && ixy === 0 && ixz === 0 && iyz === 0;
      // An isotropic tensor needs no gyroscopic term; a collider added or removed later can change
      // that either way, so the flag follows the tensor unless the body was created without it.
      if (iso) B.flags[b] &= ~BF_GYRO;
      else if (!(B.flags[b] & BF_GYRO_OFF)) B.flags[b] |= BF_GYRO;
    } else {
      B.mass[b] = 0; B.invMass[b] = 0;
      for (let i = 0; i < 6; i++) { I[o6 + i] = 0; B.invInertia[o6 + i] = 0; }
    }
    if (inPlay && dynamic) {
      // massAcc is read above and is scratch from here.
      const L = B.localCom, v = B.vel, l = 3 * b, o = 6 * b, d = this.massAcc;
      const dx = cx - L[l], dy = cy - L[l + 1], dz = cz - L[l + 2];
      if (dx !== 0 || dy !== 0 || dz !== 0) {
        quatRotate(d, 0, B.rot, 4 * b, dx, dy, dz);
        v[o] += v[o + 4] * d[2] - v[o + 5] * d[1];
        v[o + 1] += v[o + 5] * d[0] - v[o + 3] * d[2];
        v[o + 2] += v[o + 3] * d[1] - v[o + 4] * d[0];
        this.applyLockVelocity(b);
        quatRotate(d, 0, B.prevRot, 4 * b, dx, dy, dz);
        for (let i = 0; i < 3; i++) B.prevPos[l + i] += d[i];
      }
    }
    B.localCom[3 * b] = cx; B.localCom[3 * b + 1] = cy; B.localCom[3 * b + 2] = cz;
    for (let c = B.colliderHead[b]; c >= 0; c = C.next[c]) {
      const x = C.localPos[3 * c] - cx, y = C.localPos[3 * c + 1] - cy, z = C.localPos[3 * c + 2] - cz;
      C.comOffset[3 * c] = x; C.comOffset[3 * c + 1] = y; C.comOffset[3 * c + 2] = z;
      const s = this.shapes[C.shape[c]];
      // How far the surface reaches from the centre of mass, which the body turns about.
      let e = Math.sqrt(x * x + y * y + z * z) + s.boundingRadius;
      if (s.comRadius > 0) {
        // A hull built away from its origin: the same bound by way of its centre of
        // volume, which is the shorter one there. For a hull centred on its origin
        // the two differ by roundoff only, and the first is kept.
        const Q = C.localRot, q = 4 * c, qx = Q[q], qy = Q[q + 1], qz = Q[q + 2], qw = Q[q + 3];
        const px = s.com[0], py = s.com[1], pz = s.com[2];
        const tx = 2 * (qy * pz - qz * py), ty = 2 * (qz * px - qx * pz), tz = 2 * (qx * py - qy * px);
        const dx = x + px + qw * tx + qy * tz - qz * ty;
        const dy = y + py + qw * ty + qz * tx - qx * tz;
        const dz = z + pz + qw * tz + qx * ty - qy * tx;
        const byCentre = Math.sqrt(dx * dx + dy * dy + dz * dz) + s.comRadius;
        if (byCentre < e * (1 - 1e-9)) e = byCentre;
      }
      if (e > extent && !s.isStaticOnly) extent = e;
      if (s.thickness < thick) thick = s.thickness;
    }
    B.extent[b] = extent;
    B.thickness[b] = thick;
    if (B.type[b] !== BODY_STATIC) {
      // Speculative distance: a quarter of the body's thickness (at most
      // speculativeDistance) plus how far it can move in one step.
      const cfg = this.config, o = 6 * b, v = B.vel;
      const tq = cfg.speculativeScale * thick;
      const sv = Math.sqrt(v[o] * v[o] + v[o + 1] * v[o + 1] + v[o + 2] * v[o + 2]);
      const sw = Math.sqrt(v[o + 3] * v[o + 3] + v[o + 4] * v[o + 4] + v[o + 5] * v[o + 5]);
      let spec = (tq < cfg.speculativeDistance ? tq : cfg.speculativeDistance) + (sv + sw * extent) * cfg.timestep;
      if (!(B.flags[b] & BF_CCD) && spec > cfg.maxSpeculativeDistance) spec = cfg.maxSpeculativeDistance;
      B.spec[b] = spec;
    }
    // Keep the origin: COM = origin + R·localCom.
    this.setOrigin(b, ox, oy, oz);
  }

  /** Internal (slot b): the body origin (world) into out[0..3). */
  originInto(b: number, out: Float64Array | Float32Array | number[]): void {
    const t = this.tmp;
    this.originOf(b, t, 0);
    out[0] = t[0]; out[1] = t[1]; out[2] = t[2];
  }

  /** Writes the body origin (world) into out[o..]. */
  private originOf(b: number, out: Float64Array, o: number): void {
    const B = this.bodies;
    const q = B.rot, qo = 4 * b;
    const lx = B.localCom[3 * b], ly = B.localCom[3 * b + 1], lz = B.localCom[3 * b + 2];
    const qx = q[qo], qy = q[qo + 1], qz = q[qo + 2], qw = q[qo + 3];
    const tx = 2 * (qy * lz - qz * ly), ty = 2 * (qz * lx - qx * lz), tz = 2 * (qx * ly - qy * lx);
    const rx = lx + qw * tx + (qy * tz - qz * ty), ry = ly + qw * ty + (qz * tx - qx * tz), rz = lz + qw * tz + (qx * ty - qy * tx);
    out[o] = B.pos[3 * b] - rx; out[o + 1] = B.pos[3 * b + 1] - ry; out[o + 2] = B.pos[3 * b + 2] - rz;
  }

  private setOrigin(b: number, x: number, y: number, z: number): void {
    const B = this.bodies;
    const q = B.rot, qo = 4 * b;
    const lx = B.localCom[3 * b], ly = B.localCom[3 * b + 1], lz = B.localCom[3 * b + 2];
    const qx = q[qo], qy = q[qo + 1], qz = q[qo + 2], qw = q[qo + 3];
    const tx = 2 * (qy * lz - qz * ly), ty = 2 * (qz * lx - qx * lz), tz = 2 * (qx * ly - qy * lx);
    const rx = lx + qw * tx + (qy * tz - qz * ty), ry = ly + qw * ty + (qz * tx - qx * tz), rz = lz + qw * tz + (qx * ty - qy * tx);
    B.pos[3 * b] = x + rx; B.pos[3 * b + 1] = y + ry; B.pos[3 * b + 2] = z + rz;
    this.storeOrigin(b);
  }

  /**
   * Keeps the origin of slot b (bodies.origin) equal to what originOf gives. Called wherever a pose becomes final:
   * setOrigin (createBody, updateMass and _setPose go through it), the end of a fixed step and restore.
   */
  private storeOrigin(b: number): void { this.originOf(b, this.bodies.origin, 3 * b); }

  private applyLockVelocity(b: number): void {
    const B = this.bodies, L = B.locks[b], v = B.vel, o = 6 * b;
    if (L & LOCK_TX) v[o] = 0; if (L & LOCK_TY) v[o + 1] = 0; if (L & LOCK_TZ) v[o + 2] = 0;
    if (L & LOCK_RX) v[o + 3] = 0; if (L & LOCK_RY) v[o + 4] = 0; if (L & LOCK_RZ) v[o + 5] = 0;
  }

  /** World inverse inertia (rotation locks applied) of the body in slot b into out[o..o+6) (internal). */
  worldInvInertia(b: number, out: Float64Array, o: number): void {
    const B = this.bodies;
    const m = this.invM;
    quatToMat3(B.rot, 4 * b, m, 0);
    const L = B.locks[b];
    if (!(L & (LOCK_RX | LOCK_RY | LOCK_RZ))) {
      rotateSym(out, o, m, 0, B.invInertia, 6 * b);
      return;
    }
    // Restrict inertia to the allowed world axes before taking the inverse.
    // Zeroing the same rows after inversion loses the reaction torque of a
    // lock on a tilted anisotropic body, so an impulse can add excess spin.
    // Identity on locked axes keeps the reduced block invertible. Discard
    // those diagonal entries once the free block has been inverted.
    rotateSym(out, o, m, 0, B.inertia, 6 * b);
    if (L & LOCK_RX) { out[o] = 1; out[o + 3] = 0; out[o + 4] = 0; }
    if (L & LOCK_RY) { out[o + 1] = 1; out[o + 3] = 0; out[o + 5] = 0; }
    if (L & LOCK_RZ) { out[o + 2] = 1; out[o + 4] = 0; out[o + 5] = 0; }
    invertSym(out, o, out, o);
    if (L & LOCK_RX) out[o] = 0;
    if (L & LOCK_RY) out[o + 1] = 0;
    if (L & LOCK_RZ) out[o + 2] = 0;
  }

  // ---- collider transforms ----------------------------------------------------

  /** Updates world poses and boxes of b's colliders; `force` reinserts the fat boxes. */
  private syncBodyColliders(b: number, force: boolean): void {
    const B = this.bodies, C = this.colliders;
    const q = B.rot, qo = 4 * b;
    const qx = q[qo], qy = q[qo + 1], qz = q[qo + 2], qw = q[qo + 3];
    const px = B.pos[3 * b], py = B.pos[3 * b + 1], pz = B.pos[3 * b + 2];
    for (let c = B.colliderHead[b]; c >= 0; c = C.next[c]) {
      const lq = C.localRot, lo = 4 * c;
      const bx = lq[lo], by = lq[lo + 1], bz = lq[lo + 2], bw = lq[lo + 3];
      const wr = C.worldRot, wo = 4 * c;
      wr[wo] = qw * bx + qx * bw + qy * bz - qz * by;
      wr[wo + 1] = qw * by - qx * bz + qy * bw + qz * bx;
      wr[wo + 2] = qw * bz + qx * by - qy * bx + qz * bw;
      wr[wo + 3] = qw * bw - qx * bx - qy * by - qz * bz;
      const ox = C.comOffset[3 * c], oy = C.comOffset[3 * c + 1], oz = C.comOffset[3 * c + 2];
      const tx = 2 * (qy * oz - qz * oy), ty = 2 * (qz * ox - qx * oz), tz = 2 * (qx * oy - qy * ox);
      C.worldPos[3 * c] = px + ox + qw * tx + (qy * tz - qz * ty);
      C.worldPos[3 * c + 1] = py + oy + qw * ty + (qz * tx - qx * tz);
      C.worldPos[3 * c + 2] = pz + oz + qw * tz + (qx * ty - qy * tx);
      quatToMat3(wr, wo, C.worldMat, 9 * c);
      this.computeAabb(c);
      this.updateProxy(c, b, force);
    }
  }

  private computeAabb(c: number): void {
    const C = this.colliders;
    const s = this.shapes[C.shape[c]];
    const m = C.worldMat, mo = 9 * c, a = C.aabb, ao = 6 * c;
    const px = C.worldPos[3 * c], py = C.worldPos[3 * c + 1], pz = C.worldPos[3 * c + 2];
    const r = s.radius;
    let ex: number, ey: number, ez: number, cx = px, cy = py, cz = pz;
    switch (s.type) {
      case SHAPE_SPHERE: ex = ey = ez = r; break;
      case SHAPE_CAPSULE: {
        const h = s.hy;
        ex = Math.abs(m[mo + 1]) * h + r; ey = Math.abs(m[mo + 4]) * h + r; ez = Math.abs(m[mo + 7]) * h + r;
        break;
      }
      case SHAPE_BOX: {
        ex = Math.abs(m[mo]) * s.hx + Math.abs(m[mo + 1]) * s.hy + Math.abs(m[mo + 2]) * s.hz + r;
        ey = Math.abs(m[mo + 3]) * s.hx + Math.abs(m[mo + 4]) * s.hy + Math.abs(m[mo + 5]) * s.hz + r;
        ez = Math.abs(m[mo + 6]) * s.hx + Math.abs(m[mo + 7]) * s.hy + Math.abs(m[mo + 8]) * s.hz + r;
        break;
      }
      case SHAPE_CYLINDER: {
        const ax = m[mo + 1], ay = m[mo + 4], az = m[mo + 7];
        const rc = s.hx, h = s.hy;
        ex = Math.abs(ax) * h + rc * Math.sqrt(Math.max(0, 1 - ax * ax)) + r;
        ey = Math.abs(ay) * h + rc * Math.sqrt(Math.max(0, 1 - ay * ay)) + r;
        ez = Math.abs(az) * h + rc * Math.sqrt(Math.max(0, 1 - az * az)) + r;
        break;
      }
      default: {
        // Hull, mesh, heightfield, plane: transform the local box.
        const lb = s.localAabb;
        const lcx = (lb[0] + lb[3]) * 0.5, lcy = (lb[1] + lb[4]) * 0.5, lcz = (lb[2] + lb[5]) * 0.5;
        const lex = (lb[3] - lb[0]) * 0.5, ley = (lb[4] - lb[1]) * 0.5, lez = (lb[5] - lb[2]) * 0.5;
        cx = px + m[mo] * lcx + m[mo + 1] * lcy + m[mo + 2] * lcz;
        cy = py + m[mo + 3] * lcx + m[mo + 4] * lcy + m[mo + 5] * lcz;
        cz = pz + m[mo + 6] * lcx + m[mo + 7] * lcy + m[mo + 8] * lcz;
        ex = Math.abs(m[mo]) * lex + Math.abs(m[mo + 1]) * ley + Math.abs(m[mo + 2]) * lez;
        ey = Math.abs(m[mo + 3]) * lex + Math.abs(m[mo + 4]) * ley + Math.abs(m[mo + 5]) * lez;
        ez = Math.abs(m[mo + 6]) * lex + Math.abs(m[mo + 7]) * ley + Math.abs(m[mo + 8]) * lez;
        if (s.type === SHAPE_PLANE) {
          const BIG = 1e6;
          // Recompute exactly for planes: bounded only along an axis-aligned normal.
          ex = ey = ez = BIG; cx = 0; cy = 0; cz = 0;
          const nx = m[mo] * s.plane[0] + m[mo + 1] * s.plane[1] + m[mo + 2] * s.plane[2];
          const ny = m[mo + 3] * s.plane[0] + m[mo + 4] * s.plane[1] + m[mo + 5] * s.plane[2];
          const nz = m[mo + 6] * s.plane[0] + m[mo + 7] * s.plane[1] + m[mo + 8] * s.plane[2];
          const d = s.plane[3] + nx * px + ny * py + nz * pz;
          a[ao] = -BIG; a[ao + 1] = -BIG; a[ao + 2] = -BIG; a[ao + 3] = BIG; a[ao + 4] = BIG; a[ao + 5] = BIG;
          if (nx > 0.999999) a[ao + 3] = d; else if (nx < -0.999999) a[ao] = -d;
          if (ny > 0.999999) a[ao + 4] = d; else if (ny < -0.999999) a[ao + 1] = -d;
          if (nz > 0.999999) a[ao + 5] = d; else if (nz < -0.999999) a[ao + 2] = -d;
          return;
        }
        ex += r; ey += r; ez += r;
      }
    }
    a[ao] = cx - ex; a[ao + 1] = cy - ey; a[ao + 2] = cz - ez;
    a[ao + 3] = cx + ex; a[ao + 4] = cy + ey; a[ao + 5] = cz + ez;
  }

  private updateProxy(c: number, b: number, force: boolean): void {
    const C = this.colliders, a = C.aabb, o = 6 * c;
    const spec = this.bodies.spec[b];
    const tree = C.tree[c] === 0 ? this.staticTree : this.movingTree;
    const x0 = a[o] - spec, y0 = a[o + 1] - spec, z0 = a[o + 2] - spec;
    const x1 = a[o + 3] + spec, y1 = a[o + 4] + spec, z1 = a[o + 5] + spec;
    const p = C.proxy[c], bounds = this.proxyBounds;
    bounds[0] = x0; bounds[1] = y0; bounds[2] = z0; bounds[3] = x1; bounds[4] = y1; bounds[5] = z1;
    if (p >= 0 && !force && tree.contains(p, bounds)) return;
    const s = this.shapes[C.shape[c]];
    let margin = 0;
    if (C.tree[c] === 1) {
      margin = 0.25 * s.thickness;
      if (margin > this.config.aabbMargin) margin = this.config.aabbMargin;
    }
    if (p < 0) C.proxy[c] = tree.createProxy(x0 - margin, y0 - margin, z0 - margin, x1 + margin, y1 + margin, z1 + margin, c);
    else {
      // Doubles passed to a non-inlined tree update are boxed by V8.
      bounds[0] = x0 - margin; bounds[1] = y0 - margin; bounds[2] = z0 - margin;
      bounds[3] = x1 + margin; bounds[4] = y1 + margin; bounds[5] = z1 + margin;
      if (C.tree[c] === 1) this.lookAhead(b);
      tree.moveProxy(p, bounds);
    }
    this.markMoved(c);
  }

  /** Puts collider c in the buffer the next broad phase asks pairs for. */
  private markMoved(c: number): void {
    const C = this.colliders;
    if (!C.moved[c]) {
      C.moved[c] = 1;
      this.moveBuf[this.moveMeta[0]++] = c;
    }
  }

  /**
   * @internal Whether bodies a and b may collide has changed (a joint between them came, went or broke). Pairs are
   * only asked for when a box is left, so the next step asks for one body's colliders again, and it checks the
   * contacts the two have: one no longer allowed ends there, with its event.
   */
  _refilter(a: number, b: number): void {
    const C = this.colliders, B = this.bodies, K = this.contacts;
    for (let e = B.contactHead[a]; e >= 0; e = K.edgeNext[e]) {
      const k = e >> 1;
      if (K.bodyA[k] === b || K.bodyB[k] === b) K.flags[k] |= KF_REFILTER;
    }
    // A dynamic body's colliders, else a moving one's: static bodies ask only the moving tree.
    const asks = B.type[a] === BODY_DYNAMIC || (B.type[b] !== BODY_DYNAMIC && B.type[a] !== BODY_STATIC) ? a : b;
    for (let c = B.colliderHead[asks]; c >= 0; c = C.next[c]) this.markMoved(c);
  }

  /**
   * Stretches proxyBounds along body b's velocity by LOOK_AHEAD steps of it, so that a body in motion leaves its box
   * every few steps and not every step (the predicted boxes of Box2D's dynamic tree). The cap keeps a fast body from
   * pairing with all that lies far ahead of it; it scales with the world's units, as aabbMargin does.
   */
  private lookAhead(b: number): void {
    const bounds = this.proxyBounds, v = this.bodies.vel;
    const time = LOOK_AHEAD * this.config.timestep, cap = 20 * this.config.aabbMargin;
    for (let k = 0; k < 3; k++) {
      const d = v[6 * b + k] * time;
      if (d < 0) bounds[k] += Math.max(d, -cap); else bounds[k + 3] += Math.min(d, cap);
    }
  }

  // ---- body state access (slots the Body checked) --------------------------------

  /** @internal For a live slot; the Body that calls it checks. */
  _setLinearVelocity(b: number, x: number, y: number, z: number): void {
    const B = this.bodies;
    if (B.type[b] === BODY_STATIC) return;
    B.vel[6 * b] = x; B.vel[6 * b + 1] = y; B.vel[6 * b + 2] = z;
    this.applyLockVelocity(b);
    if (x !== 0 || y !== 0 || z !== 0) this.wake(b);
  }

  /** @internal One component, i 0-2 linear and 3-5 angular: the others stay in the array, not passed through a call. */
  _setVelocityAxis(b: number, i: number, v: number): void {
    const B = this.bodies;
    if (B.type[b] === BODY_STATIC) return;
    const V = B.vel, o = 6 * b + (i < 3 ? 0 : 3);
    V[6 * b + i] = v;
    const moving = V[o] !== 0 || V[o + 1] !== 0 || V[o + 2] !== 0;
    this.applyLockVelocity(b);
    if (moving) this.wake(b);
  }

  /** @internal */
  _setAngularVelocity(b: number, x: number, y: number, z: number): void {
    const B = this.bodies;
    if (B.type[b] === BODY_STATIC) return;
    B.vel[6 * b + 3] = x; B.vel[6 * b + 4] = y; B.vel[6 * b + 5] = z;
    this.applyLockVelocity(b);
    if (x !== 0 || y !== 0 || z !== 0) this.wake(b);
  }

  /** @internal Force (N) at a world point, or at the centre of mass when the point is omitted. Acts during the next fixed step, then is cleared. */
  _applyForce(b: number, fx: number, fy: number, fz: number, point?: ArrayLike<number>): void {
    const B = this.bodies;
    if (B.type[b] !== BODY_DYNAMIC) return;
    this.wake(b);
    const f = B.force, o = 6 * b;
    f[o] += fx; f[o + 1] += fy; f[o + 2] += fz;
    if (point) {
      const rx = point[0] - B.pos[3 * b], ry = point[1] - B.pos[3 * b + 1], rz = point[2] - B.pos[3 * b + 2];
      f[o + 3] += ry * fz - rz * fy; f[o + 4] += rz * fx - rx * fz; f[o + 5] += rx * fy - ry * fx;
    }
  }

  /** @internal */
  _applyTorque(b: number, tx: number, ty: number, tz: number): void {
    const B = this.bodies;
    if (B.type[b] !== BODY_DYNAMIC) return;
    this.wake(b);
    const f = B.force, o = 6 * b;
    f[o + 3] += tx; f[o + 4] += ty; f[o + 5] += tz;
  }

  /** @internal Changes the velocity at once by an impulse x, y, z (N·s) at a world point (m; the centre of mass when omitted), and wakes the body. */
  _applyImpulse(b: number, jx: number, jy: number, jz: number, point?: ArrayLike<number>): void {
    const B = this.bodies;
    if (B.type[b] !== BODY_DYNAMIC) return;
    this.wake(b);
    const im = B.invMass[b], L = B.locks[b], v = B.vel, o = 6 * b;
    if (!(L & LOCK_TX)) v[o] += im * jx;
    if (!(L & LOCK_TY)) v[o + 1] += im * jy;
    if (!(L & LOCK_TZ)) v[o + 2] += im * jz;
    if (point) {
      const rx = point[0] - B.pos[3 * b], ry = point[1] - B.pos[3 * b + 1], rz = point[2] - B.pos[3 * b + 2];
      this._applyAngularImpulse(b, ry * jz - rz * jy, rz * jx - rx * jz, rx * jy - ry * jx);
    }
  }

  /** @internal */
  _applyAngularImpulse(b: number, jx: number, jy: number, jz: number): void {
    const B = this.bodies;
    if (B.type[b] !== BODY_DYNAMIC) return;
    this.wake(b);
    const I = this.tmp;
    this.worldInvInertia(b, I, 10);
    const v = B.vel, o = 6 * b + 3;
    v[o] += I[10] * jx + I[13] * jy + I[14] * jz;
    v[o + 1] += I[13] * jx + I[11] * jy + I[15] * jz;
    v[o + 2] += I[14] * jx + I[15] * jy + I[12] * jz;
  }

  /**
   * Sets a kinematic body's velocities so that it reaches the target origin
   * and rotation after `dt` seconds.
   * @internal
   */
  _moveKinematic(b: number, position: ArrayLike<number>, rotation: ArrayLike<number> | null, dt: number): void {
    const B = this.bodies;
    if (B.type[b] !== BODY_KINEMATIC || !(dt > 0)) return;
    const t = this.tmp;
    this.originOf(b, t, 0);
    let wx = 0, wy = 0, wz = 0;
    if (rotation) {
      // Δq = target · conj(current); ω = axis · angle / dt.
      const q = B.rot, o = 4 * b;
      const cx = -q[o], cy = -q[o + 1], cz = -q[o + 2], cw = q[o + 3];
      const ax = rotation[0], ay = rotation[1], az = rotation[2], aw = rotation[3];
      let dx = aw * cx + ax * cw + ay * cz - az * cy;
      let dy = aw * cy - ax * cz + ay * cw + az * cx;
      let dz = aw * cz + ax * cy - ay * cx + az * cw;
      let dw = aw * cw - ax * cx - ay * cy - az * cz;
      if (dw < 0) { dx = -dx; dy = -dy; dz = -dz; dw = -dw; }
      const s = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (s > 1e-12) {
        const angle = 2 * atan2(s, dw);
        const k = angle / (s * dt);
        wx = dx * k; wy = dy * k; wz = dz * k;
      }
    }
    B.vel[6 * b] = (position[0] - t[0]) / dt;
    B.vel[6 * b + 1] = (position[1] - t[1]) / dt;
    B.vel[6 * b + 2] = (position[2] - t[2]) / dt;
    B.vel[6 * b + 3] = wx; B.vel[6 * b + 4] = wy; B.vel[6 * b + 5] = wz;
    this.wake(b);
  }

  /** @internal */
  _setGravityScale(b: number, s: number): void { this.bodies.gravityScale[b] = s; this.wake(b); }
  /** @internal */
  _setLocks(b: number, locks: number): void { this.bodies.locks[b] = locks; this.applyLockVelocity(b); this.wake(b); }
  /** @internal */
  _setBullet(b: number, on: boolean): void {
    if (on) this.bodies.flags[b] |= BF_CCD | BF_BULLET; else this.bodies.flags[b] &= ~(BF_CCD | BF_BULLET);
  }

  // ---- queries ------------------------------------------------------------------

  /** Closest hit on the segment from `from` to `to`, or null. Pass `out` to reuse a hit record. */
  rayCast(options: RayCastOptions): RayHit | null;
  rayCast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDistance: number, hit: RayHit, filter?: QueryFilterOptions | null): boolean;
  rayCast(ox: number | RayCastOptions, oy?: number, oz?: number, dx?: number, dy?: number, dz?: number, maxDistance?: number, hit?: RayHit, filter?: QueryFilterOptions | null): boolean | RayHit | null {
    if (typeof ox === 'number') return rayCast(this, ox, oy!, oz!, dx!, dy!, dz!, maxDistance, hit!, filter);
    const { from, to } = ox;
    assertFiniteArray(from, 3, 'rayCast from');
    assertFiniteArray(to, 3, 'rayCast to');
    const out = ox.out ?? new RayHit();
    return rayCast(this, from[0], from[1], from[2], to[0] - from[0], to[1] - from[1], to[2] - from[2], undefined, out, ox.filter) ? out : null;
  }

  /** Sweeps a convex shape between world positions at a fixed orientation. */
  shapeCast(options: ShapeCastOptions): ShapeHit | null;
  shapeCast(shape: Shape, position: ArrayLike<number>, rotation: ArrayLike<number>, dx: number, dy: number, dz: number, maxDistance: number, hit: ShapeHit, filter?: QueryFilterOptions | null): boolean;
  shapeCast(shape: Shape | ShapeCastOptions, position?: ArrayLike<number>, rotation?: ArrayLike<number>, dx?: number, dy?: number, dz?: number, maxDistance?: number, hit?: ShapeHit, filter?: QueryFilterOptions | null): boolean | ShapeHit | null {
    if (!('shape' in shape)) return shapeCast(this, this.queryBuf, shape, position!, rotation!, dx!, dy!, dz!, maxDistance, hit!, filter);
    // development only {
    if ((shape as { rotation?: unknown }).rotation !== undefined) fail('physics: shapeCast takes quaternion: [x, y, z, w], not rotation');
    // } development only
    const { from, to } = shape;
    assertFiniteArray(from, 3, 'shapeCast from');
    assertFiniteArray(to, 3, 'shapeCast to');
    const q = shape.quaternion ?? IDENTITY_ROTATION;
    assertFiniteArray(q, 4, 'shapeCast quaternion');
    const out = shape.out ?? new ShapeHit();
    return shapeCast(this, this.queryBuf, shape.shape, from, q, to[0] - from[0], to[1] - from[1], to[2] - from[2], undefined, out, shape.filter) ? out : null;
  }

  /**
   * The bodies touching the shape, each once; a supplied list is replaced in place. The numeric form writes the ids
   * of the colliders touched into `out` and returns their count, without allocating.
   */
  overlapShape(options: OverlapShapeOptions): Body[];
  overlapShape(shape: Shape, position: ArrayLike<number>, quaternion: ArrayLike<number>, out: Int32Array, filter?: QueryFilterOptions | null): number;
  overlapShape(shape: Shape | OverlapShapeOptions, position?: ArrayLike<number>, quaternion?: ArrayLike<number>, out?: Int32Array, filter?: QueryFilterOptions | null): number | Body[] {
    if (!('shape' in shape)) return overlapShape(this, this.queryBuf, shape, position!, quaternion!, out!, filter);
    // development only {
    if ((shape as { rotation?: unknown }).rotation !== undefined) fail('physics: overlapShape takes quaternion: [x, y, z, w], not rotation');
    // } development only
    assertFiniteArray(shape.position, 3, 'overlapShape position');
    const q = shape.quaternion ?? IDENTITY_ROTATION;
    assertFiniteArray(q, 4, 'overlapShape quaternion');
    const ids = this.overlapIds;
    overlapShape(this, this.queryBuf, shape.shape, shape.position, q, ids, shape.filter);
    return this.bodiesOf(ids, shape.out ?? []);
  }

  /**
   * The bodies with a collider whose bounds overlap the box, each once; a supplied list is replaced in place. The
   * numeric form writes collider ids into `out` and returns their count, without allocating.
   */
  overlapAabb(options: OverlapAabbOptions): Body[];
  overlapAabb(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, out: Int32Array, filter?: QueryFilterOptions | null): number;
  overlapAabb(minX: number | OverlapAabbOptions, minY?: number, minZ?: number, maxX?: number, maxY?: number, maxZ?: number, out?: Int32Array, filter?: QueryFilterOptions | null): number | Body[] {
    if (typeof minX === 'number') return overlapAabb(this, this.queryBuf, minX, minY!, minZ!, maxX!, maxY!, maxZ!, out!, filter);
    const { min, max } = minX;
    assertFiniteArray(min, 3, 'overlapAabb min');
    assertFiniteArray(max, 3, 'overlapAabb max');
    const ids = this.overlapIds;
    overlapAabb(this, this.queryBuf, min[0], min[1], min[2], max[0], max[1], max[2], ids, minX.filter);
    return this.bodiesOf(ids, minX.out ?? []);
  }

  /** Collider ids of the last object-form overlap. */
  private readonly overlapIds: number[] = [];
  /** Per body slot: the overlap that last listed it, so a body with many colliders is listed once without a search. */
  private overlapSeen: Uint32Array | null = null;
  private overlapMark = 0;

  private bodiesOf(ids: number[], out: Body[]): Body[] {
    const seen = this.overlapSeen ??= new Uint32Array(this.config.maxBodies);
    if (++this.overlapMark === 0xffffffff) { seen.fill(0); this.overlapMark = 1; }
    const mark = this.overlapMark, C = this.colliders, mask = this.slotMask;
    let n = 0;
    for (let i = 0; i < ids.length; i++) {
      const b = C.body[ids[i] & mask];
      if (seen[b] === mark) continue;
      seen[b] = mark;
      out[n++] = this._objs[b]!;
    }
    out.length = n;
    return out;
  }

  /** Nearest collider surface point within maxDistance metres, or null. */
  closestPoint(options: ClosestPointOptions): PointHit | null;
  closestPoint(x: number, y: number, z: number, maxDistance: number, hit: PointHit, filter?: QueryFilterOptions | null): boolean;
  closestPoint(x: number | ClosestPointOptions, y?: number, z?: number, maxDistance?: number, hit?: PointHit, filter?: QueryFilterOptions | null): boolean | PointHit | null {
    if (typeof x === 'number') return closestPoint(this, this.queryBuf, x, y!, z!, maxDistance!, hit!, filter);
    assertFiniteArray(x.point, 3, 'closestPoint point');
    if (!(x.maxDistance >= 0)) fail('closestPoint: maxDistance must be non-negative');
    const out = x.out ?? new PointHit();
    return closestPoint(this, this.queryBuf, x.point[0], x.point[1], x.point[2], x.maxDistance, out, x.filter) ? out : null;
  }

  /**
   * @internal The queries for zorzajs/cloth, which loads no code of its own for them: their numbers go in the array
   * (queries.ts rayArgs), never through a call, so a step of cloth allocates nothing.
   */
  get _q() { return QUERIES; }
  /** @internal Sets the joint store; prepareJoints(world) makes it. */
  _setJoints(J: JointStore): JointStore { (this as { joints: JointStore | null }).joints = J; return J; }

  /** A shared static body without colliders, for attaching joints to the world (created again if it was destroyed). */
  staticBody(): Body {
    // Restore rewinds handle generations, so the cached handle must rewind with them.
    let anchor = this.scalars[S_STATIC_ANCHOR];
    if (this.slotOf(anchor) < 0) this.scalars[S_STATIC_ANCHOR] = anchor = this._createBody({ type: 'static' });
    return this._objs[anchor & this.slotMask]!;
  }

  // ---- sleeping -----------------------------------------------------------------

  /** Internal (slot b): wakes the body's island. */
  wake(b: number): void {
    const B = this.bodies;
    if (B.type[b] === BODY_STATIC) return;
    if (B.flags[b] & BF_AWAKE) { B.sleepTime[b] = 0; return; }
    const root = B.islandRoot[b];
    if (root < 0) { this.wakeSingle(b); return; }
    let i = B.islandHead[root];
    B.islandHead[root] = -1;
    while (i >= 0) {
      const next = B.islandNext[i];
      B.islandNext[i] = -1; B.islandRoot[i] = -1;
      this.wakeSingle(i);
      i = next;
    }
    if (!(B.flags[b] & BF_AWAKE)) this.wakeSingle(b);
  }

  private wakeSingle(b: number): void {
    const B = this.bodies;
    B.flags[b] |= BF_AWAKE;
    B.sleepTime[b] = 0; B.blockedTime[b] = 0;
  }

  private removeFromIsland(b: number): void {
    const B = this.bodies;
    const root = B.islandRoot[b];
    if (root < 0) return;
    let prev = -1;
    for (let i = B.islandHead[root]; i >= 0; i = B.islandNext[i]) {
      if (i === b) { if (prev < 0) B.islandHead[root] = B.islandNext[i]; else B.islandNext[prev] = B.islandNext[i]; break; }
      prev = i;
    }
    B.islandRoot[b] = -1; B.islandNext[b] = -1;
  }

  /** Wakes bodies touching b (used when static geometry moves). */
  private wakeTouching(b: number): void {
    const B = this.bodies, K = this.contacts;
    for (let e = B.contactHead[b]; e >= 0; e = K.edgeNext[e]) {
      const k = e >> 1;
      const other = (e & 1) === 0 ? K.bodyB[k] : K.bodyA[k];
      this.wake(other);
    }
  }

  /** @internal Puts the body's island to sleep at once (when sleeping is allowed); for a live slot. */
  _sleepBody(b: number): void {
    const B = this.bodies;
    if (B.type[b] === BODY_STATIC || !(B.flags[b] & BF_AWAKE)) return;
    B.sleepTime[b] = this.config.timeToSleep;
  }

  // ---- contacts -----------------------------------------------------------------

  /** @internal Shared by broad-phase pairs and continuous sweeps. */
  _shouldCollide(ca: number, cb: number): boolean {
    const C = this.colliders, B = this.bodies;
    const ba = C.body[ca], bb = C.body[cb];
    if (ba === bb) return false;
    const fa = C.flags[ca], fb = C.flags[cb];
    const sa = (fa & CF_SENSOR) !== 0, sb = (fb & CF_SENSOR) !== 0;
    if (sa && sb) return false;
    const ta = B.type[ba], tb = B.type[bb];
    if (sa || sb) {
      // Sensors detect non-sensor colliders on moving bodies.
      const other = sa ? tb : ta;
      if (other === BODY_STATIC) return false;
    } else if (ta !== BODY_DYNAMIC && tb !== BODY_DYNAMIC) return false;
    const ga = C.group[ca], gb = C.group[cb];
    if (ga !== 0 && ga === gb) return ga > 0;
    if ((C.category[ca] & C.mask[cb]) === 0 || (C.category[cb] & C.mask[ca]) === 0) return false;
    if (this.joints !== null && !this.joints.shouldCollide(this, ba, bb)) return false;
    const sha = this.shapes[C.shape[ca]], shb = this.shapes[C.shape[cb]];
    if (sha.isStaticOnly && shb.isStaticOnly) return false;
    return true;
  }

  /**
   * Doubles the contact capacity (and the pair table) when it is reached. It
   * allocates, so it only happens while a scene is still filling up.
   */
  private growContacts(n: number): void {
    this.contacts.resizeContacts(n);
    this.pairs.resize(n, true);
  }

  /** New manifold for contact k; doubles the pool when it is full. */
  private allocManifold(k: number): number {
    const K = this.contacts;
    let m = K.allocManifold(k);
    if (m < 0) { this.growManifolds(2 * K.manifoldCapacity); m = K.allocManifold(k); }
    return m;
  }

  private growManifolds(n: number): void {
    this.contacts.resizeManifolds(n);
    this.solver.resize(n);
    if (this.manifoldList.length < n) this.manifoldList = new Int32Array(n);
  }

  private createContact(ca: number, cb: number): void {
    const C = this.colliders, K = this.contacts;
    // Order by shape type so pair routines see typeA ≤ typeB.
    let a = ca, b = cb;
    const ta = this.shapes[C.shape[a]].type, tb = this.shapes[C.shape[b]].type;
    if (ta > tb || (ta === tb && a > b)) { a = cb; b = ca; }
    let k = K.alloc();
    if (k < 0) { this.growContacts(2 * K.capacity); k = K.alloc(); }
    K.colliderA[k] = a; K.colliderB[k] = b;
    const ba = C.body[a], bb = C.body[b];
    K.bodyA[k] = ba; K.bodyB[k] = bb;
    let f = 0;
    if ((C.flags[a] | C.flags[b]) & CF_SENSOR) f |= KF_SENSOR;
    K.flags[k] = f;
    const mo = 4 * k;
    combineInto(K.material, mo, C.friction, C.frictionRule, a, b);
    combineInto(K.material, mo + 1, C.restitution, C.restitutionRule, a, b);
    K.material[mo + 2] = Math.max(C.rolling[a], C.rolling[b]);
    K.material[mo + 3] = Math.max(C.spinning[a], C.spinning[b]);
    K.cache[mo] = 0; K.cache[mo + 1] = 0; K.cache[mo + 2] = 0; K.cache[mo + 3] = 0;
    K.manifold[k] = -1;
    // Link into both bodies' contact lists.
    const B = this.bodies;
    const eA = 2 * k, eB = 2 * k + 1;
    K.edgePrev[eA] = -1; K.edgeNext[eA] = B.contactHead[ba];
    if (B.contactHead[ba] >= 0) K.edgePrev[B.contactHead[ba]] = eA;
    B.contactHead[ba] = eA;
    K.edgePrev[eB] = -1; K.edgeNext[eB] = B.contactHead[bb];
    if (B.contactHead[bb] >= 0) K.edgePrev[B.contactHead[bb]] = eB;
    B.contactHead[bb] = eB;
    this.pairs.insert(Math.min(a, b), Math.max(a, b), k);
  }

  private destroyContact(k: number, emitEnd: boolean): void {
    const K = this.contacts, B = this.bodies;
    const a = K.colliderA[k], b = K.colliderB[k];
    const f = K.flags[k];
    if (emitEnd && (f & KF_TOUCHING)) this.emitEnd(k);
    this.pairs.remove(Math.min(a, b), Math.max(a, b));
    for (let side = 0; side < 2; side++) {
      const e = 2 * k + side;
      const body = side === 0 ? K.bodyA[k] : K.bodyB[k];
      const p = K.edgePrev[e], n = K.edgeNext[e];
      if (p >= 0) K.edgeNext[p] = n; else B.contactHead[body] = n;
      if (n >= 0) K.edgePrev[n] = p;
      K.edgePrev[e] = -1; K.edgeNext[e] = -1;
    }
    let m = K.manifold[k];
    while (m >= 0) { const next = K.mnext[m]; K.freeManifold(m); m = next; }
    K.manifold[k] = -1;
    K.free(k);
  }

  /**
   * Events name colliders and bodies by handle, not slot: the game reads the
   * queue after the step, when a destroy may have handed a slot to another
   * body (an end event raised by destroyBody carries the handles it killed).
   */
  private pushEvent(type: number, ca: number, cb: number, ba: number, bb: number): number {
    const C = this.colliders.handle, B = this.bodies.handle;
    return this.events.push(type, C[ca], C[cb], B[ba], B[bb]);
  }

  private emitEnd(k: number): void {
    const K = this.contacts, C = this.colliders;
    const a = K.colliderA[k], b = K.colliderB[k];
    if (K.flags[k] & KF_SENSOR) {
      this.pushEvent(EVENT_SENSOR_EXIT, a, b, K.bodyA[k], K.bodyB[k]);
      return;
    }
    if (!((C.flags[a] | C.flags[b]) & CF_EV_END)) return;
    this.pushEvent(EVENT_CONTACT_END, a, b, K.bodyA[k], K.bodyB[k]);
  }

  /** Queries each moved collider's fat box against the trees and creates new contacts. */
  private updatePairs(): void {
    const C = this.colliders, n = this.moveMeta[0];
    const buf = this.queryBuf;
    for (let i = 0; i < n; i++) {
      const c = this.moveBuf[i];
      if (!C.live[c] || C.proxy[c] < 0) continue;
      const tree = C.tree[c] === 0 ? this.staticTree : this.movingTree;
      const p = C.proxy[c], bx = tree.box, o = 6 * p;
      let end = this.movingTree.query(bx, o, buf, 0);
      const movingEnd = end;
      if (C.tree[c] === 1) end = this.staticTree.query(bx, o, buf, end);
      let fresh = 0;
      for (let j = 0; j < end; j++) {
        const d = (j < movingEnd ? this.movingTree : this.staticTree).data[buf[j]];
        if (d === c) continue;
        // Both moved: the pair is handled from the lower index.
        if (C.moved[d] && d < c) continue;
        const lo = c < d ? c : d, hi = c < d ? d : c;
        if (this.pairs.find(lo, hi) >= 0) continue;
        if (!this._shouldCollide(c, d)) continue;
        buf[fresh++] = d;
      }
      // Contact slots determine constraint iteration order. Make that order
      // independent of tree traversal, including after restoring older trees.
      let gap = 1;
      while (gap * 3 + 1 < fresh) gap = gap * 3 + 1;
      for (; gap > 0; gap = Math.floor(gap / 3)) {
        for (let j = gap; j < fresh; j++) {
          const value = buf[j];
          let k = j;
          while (k >= gap && buf[k - gap] > value) { buf[k] = buf[k - gap]; k -= gap; }
          buf[k] = value;
        }
      }
      for (let j = 0; j < fresh; j++) this.createContact(c, buf[j]);
    }
    for (let i = 0; i < n; i++) C.moved[this.moveBuf[i]] = 0;
    this.moveMeta[0] = 0;
  }

  private fatOverlap(a: number, b: number): boolean {
    const C = this.colliders;
    const ta = C.tree[a] === 0 ? this.staticTree : this.movingTree;
    const tb = C.tree[b] === 0 ? this.staticTree : this.movingTree;
    const A = ta.box, Bx = tb.box, oa = 6 * C.proxy[a], ob = 6 * C.proxy[b];
    return A[oa] <= Bx[ob + 3] && A[oa + 3] >= Bx[ob] && A[oa + 1] <= Bx[ob + 4] && A[oa + 4] >= Bx[ob + 1] && A[oa + 2] <= Bx[ob + 5] && A[oa + 5] >= Bx[ob + 2];
  }

  /** Internal (slot c): loads collider c into a narrow-phase proxy. */
  setProxy(P: Convex, c: number): void {
    const C = this.colliders;
    const s = this.shapes[C.shape[c]];
    P.setShape(s);
    P.setTransform(C.worldPos, 3 * c, C.worldMat, 9 * c);
    P.featureBase = 0;
    if (s.type === SHAPE_PLANE) {
      const m = C.worldMat, mo = 9 * c, pl = s.plane;
      const nx = m[mo] * pl[0] + m[mo + 1] * pl[1] + m[mo + 2] * pl[2];
      const ny = m[mo + 3] * pl[0] + m[mo + 4] * pl[1] + m[mo + 5] * pl[2];
      const nz = m[mo + 6] * pl[0] + m[mo + 7] * pl[1] + m[mo + 8] * pl[2];
      P.triN[0] = nx; P.triN[1] = ny; P.triN[2] = nz;
      P.hx = pl[3] + nx * C.worldPos[3 * c] + ny * C.worldPos[3 * c + 1] + nz * C.worldPos[3 * c + 2];
    }
  }

  private collide(): void {
    const K = this.contacts, B = this.bodies, C = this.colliders;
    const cfg = this.config;
    this.collectActiveContacts();
    const act = this.activeContacts;
    let first = 0;
    for (;;) {
      const na = this.activeContactCount;
      let woke = false;
      for (let ai = first; ai < na; ai++) {
        const k = act[ai];
        if (!K.live[k]) continue;
        const ba = K.bodyA[k], bb = K.bodyB[k];
        const awakeA = (B.flags[ba] & BF_AWAKE) !== 0, awakeB = (B.flags[bb] & BF_AWAKE) !== 0;
        if (!awakeA && !awakeB) continue;
        const ca = K.colliderA[k], cb = K.colliderB[k];
        if (!this.fatOverlap(ca, cb)) { this.destroyContact(k, true); continue; }
        let flags = K.flags[k];
        if ((flags & KF_REFILTER) !== 0) {
          if (!this._shouldCollide(ca, cb)) { this.destroyContact(k, true); continue; }
          K.flags[k] = flags &= ~KF_REFILTER;
        }
        const spec = B.spec[ba] + B.spec[bb];
        // Tight boxes apart by more than the speculative distance: nothing to do.
        const ab = C.aabb, oa = 6 * ca, ob = 6 * cb;
        if (ab[oa] > ab[ob + 3] + spec || ab[ob] > ab[oa + 3] + spec || ab[oa + 1] > ab[ob + 4] + spec || ab[ob + 1] > ab[oa + 4] + spec || ab[oa + 2] > ab[ob + 5] + spec || ab[ob + 2] > ab[oa + 5] + spec) {
          if (K.manifold[k] >= 0) this.writeManifold(k, this.emptyBuilder);
          K.flags[k] = flags & ~KF_GEOM;
          if ((flags & KF_SENSOR) && (flags & KF_TOUCHING)) { K.flags[k] &= ~KF_TOUCHING; this.emitEnd(k); }
          continue;
        }
        const shA = this.shapes[C.shape[ca]], shB = this.shapes[C.shape[cb]];
        let touching = false, count = 0;
        if (shB.type === SHAPE_MESH || shB.type === SHAPE_HEIGHTFIELD) {
          this.setProxy(this.proxyA, ca);
          const ctx = this.meshCtx;
          NP[NP_SPEC] = spec; NP[NP_FACE_TOL] = cfg.faceTolerance; NP[NP_ID_BASE] = 0;
          shB.triangles!.collide(this, ctx, ca, cb, shB);
          this.counters[COUNT_NARROW]++;
          count = this.writeManifolds(k, ctx.builders, ctx.count);
          const limit = (flags & KF_SENSOR) ? 0 : cfg.touchSlop;
          let near = false;
          for (let i = 0; i < ctx.count && !near; i++) near = ctx.builders[i].within(limit);
          touching = count > 0 && near;
        } else {
          this.setProxy(this.proxyA, ca);
          this.setProxy(this.proxyB, cb);
          const mb = this.builder;
          mb.reset();
          NP[NP_SPEC] = spec; NP[NP_FACE_TOL] = cfg.faceTolerance; NP[NP_ID_BASE] = 0;
          collideConvexPair(this.proxyA, this.proxyB, K.cache, 4 * k, mb);
          this.counters[COUNT_NARROW]++;
          if (flags & KF_SENSOR) {
            touching = mb.count > 0 && mb.within(0);
          } else {
            count = this.writeManifold(k, mb);
            touching = count > 0 && mb.within(cfg.touchSlop);
          }
        }
        void shA;
        if (flags & KF_SENSOR) {
          const was = (flags & KF_TOUCHING) !== 0;
          if (touching && !was) { K.flags[k] = flags | KF_TOUCHING; this.pushEvent(EVENT_SENSOR_ENTER, ca, cb, ba, bb); }
          else if (!touching && was) { K.flags[k] = flags & ~KF_TOUCHING; this.emitEnd(k); }
          continue;
        }
        // Touching is decided after the solve (geometry or an impulse); keep the geometric part.
        K.flags[k] = touching ? flags | KF_GEOM : flags & ~KF_GEOM;
        if (touching) {
          // Touching a sleeping body wakes its island.
          if (!awakeA && B.type[ba] === BODY_DYNAMIC) { this.wake(ba); woke = true; }
          if (!awakeB && B.type[bb] === BODY_DYNAMIC) { this.wake(bb); woke = true; }
        }
      }
      // A contact that woke a sleeping island: the island's own contacts
      // join this pass, or its bodies would be integrated for half a step
      // with nothing under them (falling g·h/2 = 8 cm/s into the pile).
      if (!woke) break;
      first = na;
      this.appendActiveContacts();
    }
  }

  /**
   * Overlap still being pushed out keeps a body awake, but only for 2 s: an
   * overlap that a jammed pile cannot resolve is left rather than letting the
   * pile jitter forever.
   */
  private blockSleep(b: number): void {
    const B = this.bodies;
    if (B.type[b] !== BODY_DYNAMIC) return;
    const h = this.config.timestep;
    if (B.blockedTime[b] < 2) { B.blockedTime[b] += h; B.sleepTime[b] = 0; }
  }

  private activeContacts = new Int32Array(0);
  private activeContactCount = 0;
  private contactStamp = new Int32Array(0);
  private stampNow = 0;

  /**
   * Contacts with at least one awake body, from the awake bodies' contact
   * lists: everything that loops over contacts in a step walks this list, so
   * a sleeping world costs (almost) nothing.
   */
  private collectActiveContacts(): void {
    const K = this.contacts, B = this.bodies;
    if (this.activeContacts.length < K.capacity) { this.activeContacts = new Int32Array(K.capacity); this.contactStamp = new Int32Array(K.capacity); }
    this.buildAwake();
    const act = this.activeContacts, st = this.contactStamp;
    const stamp = ++this.stampNow;
    let n = 0;
    for (let i = 0; i < this.awakeCount; i++) {
      const b = this.awake[i];
      for (let e = B.contactHead[b]; e >= 0; e = K.edgeNext[e]) {
        const k = e >> 1;
        if (st[k] !== stamp) { st[k] = stamp; act[n++] = k; }
      }
    }
    this.activeContactCount = n;
  }

  /**
   * Adds the contacts of bodies woken since collectActiveContacts (those not
   * listed yet). The narrow phase creates no contacts, so the list has room.
   */
  private appendActiveContacts(): void {
    const K = this.contacts, B = this.bodies;
    this.buildAwake();
    const act = this.activeContacts, st = this.contactStamp, stamp = this.stampNow;
    let n = this.activeContactCount;
    for (let i = 0; i < this.awakeCount; i++) {
      const b = this.awake[i];
      for (let e = B.contactHead[b]; e >= 0; e = K.edgeNext[e]) {
        const k = e >> 1;
        if (st[k] !== stamp) { st[k] = stamp; act[n++] = k; }
      }
    }
    this.activeContactCount = n;
  }

  private readonly oldIds = new Float64Array(4);
  private readonly oldImp = new Float64Array(4);
  private readonly oldPos = new Float64Array(12);

  /** Merges new points into the contact's manifold, carrying impulses by feature id. Returns the point count. */
  private writeManifold(k: number, mb: ManifoldBuilder): number {
    const K = this.contacts;
    let m = K.manifold[k];
    if (mb.count === 0) {
      while (m >= 0) { const next = K.mnext[m]; K.freeManifold(m); m = next; }
      K.manifold[k] = -1;
      return 0;
    }
    if (m < 0) {
      m = this.allocManifold(k);
      K.manifold[k] = m;
    } else if (K.mnext[m] >= 0) {
      let x = K.mnext[m];
      while (x >= 0) { const next = K.mnext[x]; K.freeManifold(x); x = next; }
      K.mnext[m] = -1;
    }
    this.mergeInto(m, mb);
    return mb.count;
  }

  /** Several manifolds (mesh contacts): matches old manifolds by order and ids. */
  private writeManifolds(k: number, builders: ManifoldBuilder[], n: number): number {
    const K = this.contacts;
    let total = 0;
    let m = K.manifold[k], prev = -1;
    for (let i = 0; i < n; i++) {
      const mb = builders[i];
      if (mb.count === 0) continue;
      if (m < 0) {
        m = this.allocManifold(k);
        if (prev < 0) K.manifold[k] = m; else K.mnext[prev] = m;
      }
      this.mergeInto(m, mb);
      total += mb.count;
      prev = m;
      m = K.mnext[m];
    }
    // Free leftovers.
    let x = prev < 0 ? K.manifold[k] : K.mnext[prev];
    if (prev < 0) K.manifold[k] = -1; else K.mnext[prev] = -1;
    while (x >= 0) { const next = K.mnext[x]; K.freeManifold(x); x = next; }
    return total;
  }

  private mergeInto(m: number, mb: ManifoldBuilder): void {
    const M = this.contacts.mdata, mo = m * MS;
    const oldCount = M[mo + M_COUNT];
    const oi = this.oldIds, ol = this.oldImp, op = this.oldPos;
    for (let j = 0; j < oldCount; j++) {
      const p = mo + M_POINTS + j * PS;
      oi[j] = M[p + P_ID]; ol[j] = M[p + P_IMPULSE];
      op[3 * j] = M[p]; op[3 * j + 1] = M[p + 1]; op[3 * j + 2] = M[p + 2];
    }
    const nx = mb.n[0], ny = mb.n[1], nz = mb.n[2];
    if (oldCount === 0 || nx * M[mo + M_NX] + ny * M[mo + M_NX + 1] + nz * M[mo + M_NX + 2] < 0.95) {
      M[mo + M_FX] = 0; M[mo + M_FX + 1] = 0; M[mo + M_FX + 2] = 0; M[mo + M_TWIST] = 0;
      M[mo + M_RX] = 0; M[mo + M_RX + 1] = 0; M[mo + M_RX + 2] = 0;
    }
    M[mo + M_NX] = nx; M[mo + M_NX + 1] = ny; M[mo + M_NX + 2] = nz;
    const count = mb.count > 4 ? 4 : mb.count;
    // Old points already claimed by a new one (bit mask).
    let used = 0;
    const r2 = this.config.matchDistance * this.config.matchDistance;
    for (let i = 0; i < count; i++) {
      const p = mo + M_POINTS + i * PS;
      const id = mb.ids[i];
      const px = mb.pts[3 * i], py = mb.pts[3 * i + 1], pz = mb.pts[3 * i + 2];
      let match = -1;
      for (let j = 0; j < oldCount; j++) if (oi[j] === id && !(used & (1 << j))) { match = j; break; }
      if (match < 0) {
        // Feature changed (e.g. a vertex moved across a clipping edge): the nearest old point keeps the impulse.
        let best = r2;
        for (let j = 0; j < oldCount; j++) {
          if (used & (1 << j)) continue;
          const dx = op[3 * j] - px, dy = op[3 * j + 1] - py, dz = op[3 * j + 2] - pz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < best) { best = d2; match = j; }
        }
      }
      let imp = 0;
      if (match >= 0) { imp = ol[match]; used |= 1 << match; }
      M[p + P_X] = px; M[p + P_X + 1] = py; M[p + P_X + 2] = pz;
      M[p + P_SEP] = mb.sep[i];
      M[p + P_ID] = id;
      M[p + P_IMPULSE] = imp;
      M[p + P_TOTAL] = 0;
      M[p + P_SPEED] = 0;
    }
    M[mo + M_COUNT] = count;
  }

  // ---- stepping -------------------------------------------------------------------

  get time(): number { return this.scalars[S_TIME]; }
  get stepCount(): number { return this.scalars[S_STEPS]; }
  /** Fraction of a fixed step left in the accumulator, for interpolation. */
  get alpha(): number { return this.scalars[S_ALPHA]; }

  /** Advances by dt seconds of real time using fixed steps. Throws inside a contact listener. */
  step(dt: number): void {
    if (this.queue.inListener) notInListener('step');
    this.events.clear();
    const cfg = this.config, s = this.scalars, h = cfg.timestep;
    // Only an interrupted step leaves whole ticks in the accumulator. Recover their
    // count from the saved fraction: subtracting 0.01 from 0.03 twice leaves less than 0.01.
    let pending = 0;
    if (s[S_ACC] >= h) {
      pending = Math.round(s[S_ACC] / h - s[S_ALPHA]);
      s[S_ACC] = s[S_ALPHA] * h;
    }
    s[S_ACC] += dt * cfg.timeScale;
    const before = s[S_STEPS];
    let n = 0;
    try {
      while (pending > 0 && n < cfg.maxStepsPerCall) {
        this.fixedStep();
        pending--;
        n++;
      }
      while (s[S_ACC] >= h && n < cfg.maxStepsPerCall) {
        this.fixedStep();
        s[S_ACC] -= h;
        n++;
      }
    } catch (error) {
      // Only a completed tick reaches the listeners. Charge it even when a listener throws.
      if (pending > 0 && s[S_STEPS] > before + n) { pending--; n++; }
      else if (s[S_STEPS] > before + n) { s[S_ACC] -= h; n++; }
      this.lastSteps = n;
      // Preserve unfinished ticks up to this call's limit and the interpolation fraction.
      const whole = Math.floor(s[S_ACC] / h);
      const remainder = s[S_ACC] - whole * h;
      s[S_ALPHA] = remainder / h;
      if (pending > 0 || whole > cfg.maxStepsPerCall - n) {
        s[S_ACC] = Math.min(pending + whole, cfg.maxStepsPerCall - n) * h + remainder;
      }
      throw error;
    }
    if (s[S_ACC] >= h) s[S_ACC] -= Math.floor(s[S_ACC] / h) * h;
    s[S_ALPHA] = s[S_ACC] / h;
    this.lastSteps = n;
  }

  /**
   * Optional clock for per-phase timings (for example `() => performance.now()`).
   * When set, each fixed step adds the time spent in every phase to `timings`
   * (indexed by the PHASE_* constants). Timings are not simulation state:
   * they are not hashed or snapshotted.
   */
  setClock(clock: (() => number) | null): void { this.clock = clock; this.timings.fill(0); }
  private clock: (() => number) | null = null;
  /** Accumulated milliseconds per phase since setClock (PHASE_* indices). */
  readonly timings = new Float64Array(PHASE_COUNT);
  /**
   * Cumulative work counters (COUNT_* in solver.ts): narrow-phase pair calls,
   * constraints prepared, constraint visits and velocity passes. Not
   * simulation state: not hashed or snapshotted.
   */
  readonly counters = new Float64Array(COUNT_SIZE);
  private readonly clockMark = new Float64Array(1);
  private mark(phase: number): void {
    const clk = this.clock;
    if (clk === null) return;
    const t = clk();
    this.timings[phase] += t - this.clockMark[0];
    this.clockMark[0] = t;
  }

  /** One fixed step. Throws inside a contact listener. */
  fixedStep(): void {
    if (this.queue.inListener) notInListener('fixedStep');
    const cfg = this.config, B = this.bodies;
    const h = cfg.timestep;
    if (this.clock !== null) this.clockMark[0] = this.clock();
    const W = this.waters, waves = W !== null && W.timeVarying;
    if (waves) {
      for (let b = 0; b < B.high; b++) {
        if (B.live[b] && B.type[b] === BODY_DYNAMIC && (B.flags[b] & BF_AWAKE) === 0 && W.nearWaves(B, b)) this.wake(b);
      }
    }
    // Interpolation start pose (awake bodies only: a sleeping world costs nothing here).
    this.buildAwake();
    for (let i = 0; i < this.awakeCount; i++) {
      const b = this.awake[i];
      const p = 3 * b, q = 4 * b;
      B.prevPos[p] = B.pos[p]; B.prevPos[p + 1] = B.pos[p + 1]; B.prevPos[p + 2] = B.pos[p + 2];
      B.prevRot[q] = B.rot[q]; B.prevRot[q + 1] = B.rot[q + 1]; B.prevRot[q + 2] = B.rot[q + 2]; B.prevRot[q + 3] = B.rot[q + 3];
    }
    // Contacts are re-collided collisionSubsteps times per step, each time
    // followed by its share of the solver substeps: thin, fast-turning bodies
    // need fresher contact points than one narrow phase per step gives.
    const nc = cfg.collisionSubsteps;
    for (let k = 0; k < nc; k++) {
      this.lastInner = k === nc - 1;
      this.updatePairs();
      if (this.joints !== null) this.joints.wakeConnected(this);
      this.mark(PHASE_BROAD);
      this.collide();
      this.mark(PHASE_NARROW);
      this.sp[1] = h / nc;
      if (waves) this.sp[2] = this.scalars[S_TIME] + k * this.sp[1];
      this.solve(k === 0);
      this.mark(PHASE_SOLVER);
      this.finalizeBodies();
      this.continuous();
      this.mark(PHASE_POSITIONS);
      this.contactEvents();
      this.mark(PHASE_EVENTS);
    }
    // The poses are final: the origins of the bodies that moved, before sleep and the listeners.
    for (let i = 0; i < this.awakeCount; i++) this.storeOrigin(this.awake[i]);
    if (cfg.enableSleep) {
      if (W !== null && W.count > 0) W.hold(this.awake, this.awakeCount, this);
      this.updateSleep();
    }
    if (this.joints !== null) this.joints.checkBreaks(this);
    this.mark(PHASE_SLEEP);
    this.scalars[S_TIME] += h;
    this.scalars[S_STEPS] += 1;
    if (this.listened) {
      this.queue.inListener = true;
      try { this.dispatchContacts(); } finally {
        // A throwing listener ends delivery of this batch, including appended events.
        this.queue.dispatched = this.events.count;
        this.queue.inListener = false;
      }
    }
  }

  private buildAwake(): void {
    const B = this.bodies, high = B.high;
    let n = 0;
    for (let b = 0; b < high; b++) {
      if (B.live[b] && (B.flags[b] & BF_AWAKE) && B.type[b] !== BODY_STATIC) this.awake[n++] = b;
    }
    this.awakeCount = n;
  }

  private solve(firstInner: boolean): void {
    const h = this.sp[1];
    const cfg = this.config, B = this.bodies, K = this.contacts;
    this.buildAwake();
    const n = Math.max(1, Math.round(cfg.substeps / cfg.collisionSubsteps)), sh = h / n, invSh = 1 / sh;

    B.delta.fill(0, 0, 6 * B.high);

    // Solver masses: awake dynamic bodies only; everything else acts as infinitely heavy.
    for (let i = 0; i < this.awakeCount; i++) {
      const b = this.awake[i];
      if (B.type[b] === BODY_DYNAMIC) {
        const im = B.invMass[b], L = B.locks[b];
        B.invMassVec[3 * b] = L & LOCK_TX ? 0 : im;
        B.invMassVec[3 * b + 1] = L & LOCK_TY ? 0 : im;
        B.invMassVec[3 * b + 2] = L & LOCK_TZ ? 0 : im;
        this.worldInvInertia(b, B.invInertiaWorld, 6 * b);
      }
    }
    // Constraint list: manifolds of non-sensor contacts with an awake body.
    let mc = 0;
    const list = this.manifoldList, act = this.activeContacts, na = this.activeContactCount;
    for (let ai = 0; ai < na; ai++) {
      const k = act[ai];
      if (!K.live[k] || (K.flags[k] & (KF_SENSOR | KF_DISABLED))) continue;
      const ba = K.bodyA[k], bb = K.bodyB[k];
      if (!((B.flags[ba] & BF_AWAKE) && B.type[ba] === BODY_DYNAMIC) && !((B.flags[bb] & BF_AWAKE) && B.type[bb] === BODY_DYNAMIC)) continue;
      for (let m = K.manifold[k]; m >= 0; m = K.mnext[m]) {
        if (mc < list.length) list[mc++] = m;
      }
    }
    const S = this.solver, P = S.prm;
    S.sweeps = cfg.blockSweeps;
    P[P_H] = sh; P[P_INVH] = invSh; P[P_SLOP] = cfg.contactSlop;
    P[P_MAXPUSH] = cfg.maxPushVelocity;
    P[P_BLEND] = cfg.softnessBlend; P[P_TOL] = cfg.relaxTolerance * gMag(cfg.gravity) * sh;
    P[P_BETA] = cfg.baumgarte; P[P_MAXCORR] = cfg.maxCorrection; P[P_HERTZ] = cfg.contactHertz;
    P[P_ZETA] = cfg.contactDampingRatio; P[P_BAUMGARTE] = cfg.baumgarte; P[P_REST_THRESHOLD] = cfg.restitutionThreshold;
    P[P_RIGID] = cfg.contactMode === 'rigid' ? 1 : 0;
    {
      const g = cfg.gravity, gl = Math.sqrt(g[0] * g[0] + g[1] * g[1] + g[2] * g[2]);
      P[P_UPX] = gl > 0 ? -g[0] / gl : 0; P[P_UPY] = gl > 0 ? -g[1] / gl : 0; P[P_UPZ] = gl > 0 ? -g[2] / gl : 0;
    }
    this.sp[0] = sh;
    S.prepare(B, K, list, mc);
    const support = cfg.contactMode !== 'ngs' && cfg.supportPass && (P[P_UPX] !== 0 || P[P_UPY] !== 0 || P[P_UPZ] !== 0);
    if (support) this.buildSupportLevels();
    const J = this.joints;
    if (J !== null) { J.stepParams[0] = sh; J.stepParams[1] = cfg.jointBaumgarte; J.prepare(firstInner); }
    const ngs = cfg.contactMode === 'ngs', rigid = cfg.contactMode === 'rigid';
    const tol = P[P_TOL];
    const waveTime = this.sp[2], waves = this.waters !== null && this.waters.timeVarying;
    for (let s = 0; s < n; s++) {
      if (waves) this.sp[2] = waveTime + s * sh;
      this.integrateVelocities();
      S.trackApproach(B);
      J?.warmStart(this);
      S.warmStart(B, false);
      // Joints are few: extra passes over them alone tighten chains and loaded
      // limits; the coupled passes below then let the contacts have the last word.
      if (J !== null && J.count > 0) for (let it = 0; it < cfg.jointPasses; it++) J.solve(this, it === 0);
      if (rigid) {
        // Velocity passes with the push-out bias, repeated on the bodies that
        // still change, so the positions integrated next are consistent.
        let prev = this.activeA, cur = this.activeB;
        let budget = cfg.relaxBudget;
        const minPasses = cfg.iterations;
        S.beginStage();
        for (let it = 0; it < cfg.maxRelaxIterations; it++) {
          const full = it < minPasses;
          cur.fill(0, 0, B.high);
          J?.solve(this, it === 0);
          S.solve(B, true, false, false, full ? null : prev, cur);
          if (!full) budget -= S.visited;
          if (it + 1 >= minPasses && (S.res[0] <= tol || budget <= 0)) break;
          const t = prev; prev = cur; cur = t;
        }
        if (support) S.supportPass(B, false);
        this.integratePositions();
        {
          // Relax: unbiased passes take the push-out velocity back out of the
          // manifolds that were pushed, repeated until it is gone so pushing
          // never leaves bodies moving.
          // Only the bodies a push touched (and, pass by pass, those their
          // changes reach): re-solving untouched contacts after the position
          // update only adds error.
          let rp = this.pushed, rc = this.activeB;
          let rbudget = cfg.relaxBudget;
          S.beginStage();
          for (let it = 0; it < cfg.maxRelaxIterations; it++) {
            rc.fill(0, 0, B.high);
            J?.solve(this, it === 0);
            S.solve(B, false, false, (it & 1) === 1, rp, rc);
            rbudget -= S.visited;
            if (S.visited === 0 || S.res[0] <= tol || rbudget <= 0) break;
            const t = rp === this.pushed ? this.activeA : rp; rp = rc; rc = t;
          }
          this.pushed.fill(0, 0, B.high);
          if (support) S.supportPass(B, true);
        }
        if (J !== null && J.count > 0 && cfg.jointSubstepProjection > 0) J.project(this, cfg.jointSubstepProjection);
        S.accumulateTotals();
        continue;
      }
      if (!ngs) {
        S.beginStage();
        for (let it = 0; it < cfg.iterations; it++) {
          J?.solve(this, it === 0);
          S.solve(B, true, false, (it & 1) === 1, null, null);
        }
        if (support) S.supportPass(B, false);
        this.integratePositions();
      }
      // Relax (NGS mode: the velocity solve): rigid passes. After the first
      // full pass(es), further passes only revisit constraints next to bodies
      // whose velocity still changed by more than the tolerance.
      const minPasses = ngs ? cfg.iterations + cfg.relaxIterations : cfg.relaxIterations;
      let prev = this.activeA, cur = this.activeB;
      let budget = cfg.relaxBudget;
      S.beginStage();
      for (let it = 0; it < cfg.maxRelaxIterations; it++) {
        const full = it < minPasses;
        cur.fill(0, 0, B.high);
        J?.solve(this, it === 0);
        S.solve(B, false, false, false, full ? null : prev, cur);
        if (!full) budget -= S.visited;
        if (it + 1 >= minPasses && (S.res[0] <= tol || budget <= 0)) break;
        const t = prev; prev = cur; cur = t;
      }
      if (ngs) this.integratePositions();
      // Joint drift grows within a step when links swing fast; project after every substep.
      if (J !== null && J.count > 0 && cfg.jointSubstepProjection > 0) J.project(this, cfg.jointSubstepProjection);
      S.accumulateTotals();
    }
    if (ngs) {
      // Position projection once per step, after the substeps.
      for (let it = 0; it < cfg.positionIterations; it++) S.positionSolve(B, this.corr);
      this.applyCorrections();
    }
    J?.project(this, cfg.jointIterations);
    S.restitution(B);
    S.store(K);
    J?.store(this);
  }

  private levelOf = new Int32Array(0);
  private levelDeg = new Int32Array(0);
  private levelStart = new Int32Array(0);
  private levelCursor = new Int32Array(0);
  private levelQueue = new Int32Array(0);
  private levelBucket = new Int32Array(0);
  private levelAdj = new Int32Array(0);

  /**
   * Support levels for the solver's support pass: 0 for bodies the solver
   * cannot move (static, kinematic, asleep), then the number of contacts to
   * the nearest such body, found breadth-first over this step's constraints.
   */
  private buildSupportLevels(): void {
    const S = this.solver, B = this.bodies, n = S.count, idx = S.idx;
    const nb = B.capacity;
    if (this.levelOf.length < nb) {
      this.levelOf = new Int32Array(nb); this.levelDeg = new Int32Array(nb); this.levelStart = new Int32Array(nb);
      this.levelCursor = new Int32Array(nb); this.levelQueue = new Int32Array(nb); this.levelBucket = new Int32Array(nb + 2);
    }
    if (this.levelAdj.length < 2 * S.capacity) this.levelAdj = new Int32Array(2 * S.capacity);
    const level = this.levelOf, deg = this.levelDeg, start = this.levelStart, cursor = this.levelCursor, queue = this.levelQueue, adj = this.levelAdj;
    const mv = B.invMassVec, iw = B.invInertiaWorld;
    for (let i = 0; i < 2 * n; i++) { const b = idx[3 * (i >> 1) + (i & 1)]; level[b] = -2; deg[b] = 0; }
    for (let c = 0; c < n; c++) { deg[idx[3 * c]]++; deg[idx[3 * c + 1]]++; }
    // Adjacency slices in first-visit order (deterministic).
    let off = 0;
    for (let i = 0; i < 2 * n; i++) {
      const b = idx[3 * (i >> 1) + (i & 1)];
      if (level[b] !== -2) continue;
      start[b] = off; cursor[b] = off; off += deg[b];
      const immovable = mv[3 * b] === 0 && mv[3 * b + 1] === 0 && mv[3 * b + 2] === 0 && iw[6 * b] === 0 && iw[6 * b + 1] === 0 && iw[6 * b + 2] === 0;
      level[b] = immovable ? -3 : -1;
    }
    for (let c = 0; c < n; c++) {
      const a = idx[3 * c], b = idx[3 * c + 1];
      adj[cursor[a]++] = b;
      adj[cursor[b]++] = a;
    }
    // Breadth-first from the immovable bodies.
    let tail = 0;
    for (let i = 0; i < 2 * n; i++) {
      const b = idx[3 * (i >> 1) + (i & 1)];
      if (level[b] === -3) { level[b] = 0; queue[tail++] = b; }
    }
    let head = 0, maxLevel = 0;
    while (head < tail) {
      const b = queue[head++];
      const l = level[b] + 1;
      const e1 = start[b] + deg[b];
      for (let e = start[b]; e < e1; e++) {
        const o = adj[e];
        if (level[o] !== -1) continue;
        level[o] = l;
        if (l > maxLevel) maxLevel = l;
        queue[tail++] = o;
      }
    }
    S.buildSupportOrder(level, maxLevel, this.levelBucket, B.thickness);
  }

  private integrateVelocities(): void {
    const h = this.sp[0];
    const cfg = this.config, B = this.bodies, g = cfg.gravity;
    const vel = B.vel, F = B.force, mv = B.invMassVec, iw = B.invInertiaWorld;
    const maxV = cfg.maxLinearSpeed, maxW = cfg.maxAngularSpeed;
    const W = this.waters, hasWater = W !== null && W.count > 0;
    for (let i = 0; i < this.awakeCount; i++) {
      const b = this.awake[i];
      if (B.type[b] !== BODY_DYNAMIC) continue;
      const o = 6 * b;
      const ld = 1 / (1 + h * B.linearDamping[b]), ad = 1 / (1 + h * B.angularDamping[b]);
      const gs = B.gravityScale[b];
      const mx = mv[3 * b], my = mv[3 * b + 1], mz = mv[3 * b + 2];
      // Gravity acts on unlocked axes only (mass·g·invMass = g).
      let vx = vel[o] * ld + h * ((mx !== 0 ? g[0] * gs : 0) + mx * F[o]);
      let vy = vel[o + 1] * ld + h * ((my !== 0 ? g[1] * gs : 0) + my * F[o + 1]);
      let vz = vel[o + 2] * ld + h * ((mz !== 0 ? g[2] * gs : 0) + mz * F[o + 2]);
      const tx = F[o + 3], ty = F[o + 4], tz = F[o + 5];
      const io = 6 * b;
      let wx = vel[o + 3] * ad + h * (iw[io] * tx + iw[io + 3] * ty + iw[io + 4] * tz);
      let wy = vel[o + 4] * ad + h * (iw[io + 3] * tx + iw[io + 1] * ty + iw[io + 5] * tz);
      let wz = vel[o + 5] * ad + h * (iw[io + 4] * tx + iw[io + 5] * ty + iw[io + 2] * tz);
      if (hasWater) {
        const water = this.waterVelocity;
        water[0] = vx; water[1] = vy; water[2] = vz;
        water[3] = wx; water[4] = wy; water[5] = wz;
        W!.integrate(b, B, this.colliders, this.shapes, g, this.sp, water, this.events);
        vx = water[0]; vy = water[1]; vz = water[2];
        wx = water[3]; wy = water[4]; wz = water[5];
      }
      const v2 = vx * vx + vy * vy + vz * vz;
      if (v2 > maxV * maxV) { const s = maxV / Math.sqrt(v2); vx *= s; vy *= s; vz *= s; }
      const w2 = wx * wx + wy * wy + wz * wz;
      if (w2 > maxW * maxW) { const s = maxW / Math.sqrt(w2); wx *= s; wy *= s; wz *= s; }
      vel[o] = vx; vel[o + 1] = vy; vel[o + 2] = vz;
      vel[o + 3] = wx; vel[o + 4] = wy; vel[o + 5] = wz;
    }
  }

  private readonly corr: Float64Array;
  private readonly activeA: Uint8Array;
  /** Largest position correction a body received during the current step (blocks sleep). */
  private readonly corrMax: Float64Array;
  private readonly activeB: Uint8Array;

  /** Bodies with a contact pushed out in the current substep (relax starts from them). */
  private readonly pushed: Uint8Array;
  /** True during the last collision substep of a fixed step. */
  private lastInner = true;

  /** Applies position-projection displacements to the poses of awake bodies. */
  private applyCorrections(): void {
    const B = this.bodies, c = this.corr, pos = B.pos, rot = B.rot;
    for (let i = 0; i < this.awakeCount; i++) {
      const b = this.awake[i], o = 6 * b;
      const px = c[o], py = c[o + 1], pz = c[o + 2], ax = c[o + 3], ay = c[o + 4], az = c[o + 5];
      if (px === 0 && py === 0 && pz === 0 && ax === 0 && ay === 0 && az === 0) continue;
      const m = Math.abs(px) + Math.abs(py) + Math.abs(pz) + B.extent[b] * (Math.abs(ax) + Math.abs(ay) + Math.abs(az));
      if (m > this.corrMax[b]) this.corrMax[b] = m;
      pos[3 * b] += px; pos[3 * b + 1] += py; pos[3 * b + 2] += pz;
      const q = 4 * b;
      const qx = rot[q], qy = rot[q + 1], qz = rot[q + 2], qw = rot[q + 3];
      rot[q] = qx + 0.5 * (ax * qw + ay * qz - az * qy);
      rot[q + 1] = qy + 0.5 * (ay * qw + az * qx - ax * qz);
      rot[q + 2] = qz + 0.5 * (az * qw + ax * qy - ay * qx);
      rot[q + 3] = qw - 0.5 * (ax * qx + ay * qy + az * qz);
      quatNormalize(rot, q);
      c[o] = 0; c[o + 1] = 0; c[o + 2] = 0; c[o + 3] = 0; c[o + 4] = 0; c[o + 5] = 0;
    }
  }

  /** Solver dt, collision dt and water time at the beginning of a solver substep. */
  private readonly sp = new Float64Array(3);
  private readonly gyroM = new Float64Array(9);
  private readonly gyroQ = new Float64Array(4);
  private readonly gyroI = new Float64Array(12);

  private integratePositions(): void {
    const h = this.sp[0];
    const B = this.bodies, vel = B.vel, pos = B.pos, rot = B.rot, delta = B.delta;
    const M = this.gyroM, I = this.gyroI;
    for (let i = 0; i < this.awakeCount; i++) {
      const b = this.awake[i];
      const o = 6 * b, p = 3 * b, q = 4 * b;
      const vx = vel[o], vy = vel[o + 1], vz = vel[o + 2];
      let wx = vel[o + 3], wy = vel[o + 4], wz = vel[o + 5];
      pos[p] += h * vx; pos[p + 1] += h * vy; pos[p + 2] += h * vz;
      delta[o] += h * vx; delta[o + 1] += h * vy; delta[o + 2] += h * vz;
      const ax = h * wx, ay = h * wy, az = h * wz;
      delta[o + 3] += ax; delta[o + 4] += ay; delta[o + 5] += az;
      if (ax === 0 && ay === 0 && az === 0) continue;
      const gyro = (B.flags[b] & BF_GYRO) !== 0 && B.type[b] === BODY_DYNAMIC && (B.locks[b] & (LOCK_RX | LOCK_RY | LOCK_RZ)) === 0;
      const qx = rot[q], qy = rot[q + 1], qz = rot[q + 2], qw = rot[q + 3];
      if (!gyro) {
        // q += ½·(ω h)·q, then normalise.
        rot[q] = qx + 0.5 * (ax * qw + ay * qz - az * qy);
        rot[q + 1] = qy + 0.5 * (ay * qw + az * qx - ax * qz);
        rot[q + 2] = qz + 0.5 * (az * qw + ax * qy - ay * qx);
        rot[q + 3] = qw - 0.5 * (ax * qx + ay * qy + az * qz);
        quatNormalize(rot, q);
        continue;
      }
      // Torque-free rotation keeps world angular momentum L. Midpoint rule:
      // rotate half a step, take ω = I(q½)⁻¹·L there, rotate the full step
      // with it, then ω = I(q)⁻¹·L. Second order, so energy stays bounded.
      quatToMat3(rot, q, M, 0);
      rotateSym(I, 0, M, 0, B.inertia, 6 * b);
      const Lx = I[0] * wx + I[3] * wy + I[4] * wz;
      const Ly = I[3] * wx + I[1] * wy + I[5] * wz;
      const Lz = I[4] * wx + I[5] * wy + I[2] * wz;
      const hx = 0.5 * ax, hy = 0.5 * ay, hz = 0.5 * az;
      const T = this.gyroQ;
      T[0] = qx + 0.5 * (hx * qw + hy * qz - hz * qy);
      T[1] = qy + 0.5 * (hy * qw + hz * qx - hx * qz);
      T[2] = qz + 0.5 * (hz * qw + hx * qy - hy * qx);
      T[3] = qw - 0.5 * (hx * qx + hy * qy + hz * qz);
      quatNormalize(T, 0);
      quatToMat3(T, 0, M, 0);
      rotateSym(I, 6, M, 0, B.invInertia, 6 * b);
      const mx = (I[6] * Lx + I[9] * Ly + I[10] * Lz) * h;
      const my = (I[9] * Lx + I[7] * Ly + I[11] * Lz) * h;
      const mz = (I[10] * Lx + I[11] * Ly + I[8] * Lz) * h;
      rot[q] = qx + 0.5 * (mx * qw + my * qz - mz * qy);
      rot[q + 1] = qy + 0.5 * (my * qw + mz * qx - mx * qz);
      rot[q + 2] = qz + 0.5 * (mz * qw + mx * qy - my * qx);
      rot[q + 3] = qw - 0.5 * (mx * qx + my * qy + mz * qz);
      quatNormalize(rot, q);
      // The displacement used by the contact rows is the rotation actually applied.
      delta[o + 3] += mx - ax; delta[o + 4] += my - ay; delta[o + 5] += mz - az;
      quatToMat3(rot, q, M, 0);
      rotateSym(I, 6, M, 0, B.invInertia, 6 * b);
      wx = I[6] * Lx + I[9] * Ly + I[10] * Lz;
      wy = I[9] * Lx + I[7] * Ly + I[11] * Lz;
      wz = I[10] * Lx + I[11] * Ly + I[8] * Lz;
      vel[o + 3] = wx; vel[o + 4] = wy; vel[o + 5] = wz;
    }
  }

  private finalizeBodies(): void {
    const h = this.sp[1];
    const cfg = this.config, B = this.bodies, vel = B.vel;
    for (let i = 0; i < this.awakeCount; i++) {
      const b = this.awake[i];
      const o = 6 * b;
      const vx = vel[o], vy = vel[o + 1], vz = vel[o + 2], wx = vel[o + 3], wy = vel[o + 4], wz = vel[o + 5];
      const v2 = vx * vx + vy * vy + vz * vz;
      const w2 = wx * wx + wy * wy + wz * wz;
      const ext = B.extent[b];
      const thr = B.sleepThreshold[b];
      // Still being pushed out of overlap: not at rest even if slow.
      const pushed = this.corrMax[b] > 4 * cfg.contactSlop;
      this.corrMax[b] = 0;
      let moving = !(B.flags[b] & BF_ALLOW_SLEEP) || pushed || v2 > thr * thr || w2 * ext * ext > thr * thr;
      if (!moving) {
        // Slow but steady motion (a ball rolling at a few cm/s, a slow slide, a
        // slow pendulum) carries the body away from where it became slow;
        // resting jitter does not. Only the latter may settle and sleep.
        const P = B.pos, R = B.rot, Q = B.quietPos, QR = B.quietRot, p = 3 * b, q = 4 * b;
        const dx = P[p] - Q[p], dy = P[p + 1] - Q[p + 1], dz = P[p + 2] - Q[p + 2];
        let dot = R[q] * QR[q] + R[q + 1] * QR[q + 1] + R[q + 2] * QR[q + 2] + R[q + 3] * QR[q + 3];
        if (dot < 0) dot = -dot;
        const s2 = 1 - dot * dot;
        const turn = s2 > 0 ? 2 * Math.sqrt(s2) : 0;
        // Allowed: a little settling plus drift slower than a fifth of the
        // sleep threshold (solver creep in a pile, not motion anyone watches).
        let tol = 0.1 * B.thickness[b];
        if (tol > 0.0005) tol = 0.0005;
        // (Jointed bodies get none: joints do not creep, and a slow pendulum
        // dwells at its turning points.)
        if (B.jointHead[b] < 0) tol += 0.2 * thr * B.sleepTime[b];
        if (Math.sqrt(dx * dx + dy * dy + dz * dz) + turn * ext > tol) moving = true;
      }
      if (moving) {
        B.sleepTime[b] = 0;
        const p = 3 * b, q = 4 * b;
        B.quietPos[p] = B.pos[p]; B.quietPos[p + 1] = B.pos[p + 1]; B.quietPos[p + 2] = B.pos[p + 2];
        B.quietRot[q] = B.rot[q]; B.quietRot[q + 1] = B.rot[q + 1]; B.quietRot[q + 2] = B.rot[q + 2]; B.quietRot[q + 3] = B.rot[q + 3];
      } else {
        B.sleepTime[b] += h;
        // Settling: a body that has stayed below the sleep threshold for a
        // while loses a fraction of its (residual, solver-noise sized) motion
        // each step, so resting piles come to rest instead of creeping.
        const sd = cfg.sleepDamping;
        if (sd > 0 && B.sleepTime[b] > 0.6 * cfg.timeToSleep && B.type[b] === BODY_DYNAMIC && B.jointHead[b] < 0) {
          const k = 1 - sd;
          for (let j = 0; j < 6; j++) vel[o + j] *= k;
        }
      }
      // Speculative distance for the coming step.
      // Base distance scaled to the body (a quarter of its thickness, at most
      // speculativeDistance), plus how far it can move this step.
      const tq = cfg.speculativeScale * B.thickness[b];
      let spec = (tq < cfg.speculativeDistance ? tq : cfg.speculativeDistance) + (Math.sqrt(v2) + Math.sqrt(w2) * ext) * h;
      if (!(B.flags[b] & BF_CCD) && spec > cfg.maxSpeculativeDistance) spec = cfg.maxSpeculativeDistance;
      B.spec[b] = spec;
      // Forces apply for the whole fixed step (all collision substeps).
      if (this.lastInner) for (let k = 0; k < 6; k++) B.force[o + k] = 0;
      this.syncBodyColliders(b, false);
    }
  }

  /** Continuous collision for ccd bodies (see ccd.ts). */
  private continuous(): void {
    if (this.awakeCount === 0) return;
    continuousCollision(this);
  }

  /** Internal (slot b): refreshes a body's collider poses and broad-phase boxes after its pose changed in place. */
  syncBody(b: number): void { this.syncBodyColliders(b, false); }

  private updateSleep(): void {
    const cfg = this.config, B = this.bodies, K = this.contacts;
    const n = this.awakeCount, uf = this.uf, minT = this.ufSleep, fl = this.ufFlags;
    // Union-find over awake dynamic bodies connected by touching contacts and joints.
    for (let i = 0; i < n; i++) { const b = this.awake[i]; uf[b] = b; }
    const act = this.activeContacts, na = this.activeContactCount;
    for (let ai = 0; ai < na; ai++) {
      const k = act[ai];
      if (!K.live[k]) continue;
      const f = K.flags[k];
      if (!(f & KF_TOUCHING) || (f & (KF_SENSOR | KF_DISABLED))) continue;
      const a = K.bodyA[k], b = K.bodyB[k];
      if (B.type[a] !== BODY_DYNAMIC || B.type[b] !== BODY_DYNAMIC) continue;
      if (!(B.flags[a] & BF_AWAKE) || !(B.flags[b] & BF_AWAKE)) continue;
      this.union(a, b);
    }
    if (this.joints !== null) this.joints.unionIslands(this);
    this.mark(PHASE_ISLANDS);
    // Bodies still overlapping something are being pushed apart: not at rest.
    {
      // Deeper than a twentieth of the thinner body (at most 0.1 mm, at least the slop).
      const M = K.mdata;
      for (let ai = 0; ai < na; ai++) {
        const k = act[ai];
        if (!K.live[k] || !(K.flags[k] & KF_TOUCHING)) continue;
        const ta = B.thickness[K.bodyA[k]], tb = B.thickness[K.bodyB[k]];
        let lim = 0.05 * (ta < tb ? ta : tb);
        if (lim > 1e-4) lim = 1e-4;
        if (lim < 4 * cfg.contactSlop) lim = 4 * cfg.contactSlop;
        const limit = -lim;
        for (let m = K.manifold[k]; m >= 0; m = K.mnext[m]) {
          const mo = m * MS, count = M[mo + M_COUNT];
          let deep = false;
          for (let j = 0; j < count; j++) if (M[mo + M_POINTS + j * PS + P_SEP] < limit) { deep = true; break; }
          if (deep) { this.blockSleep(K.bodyA[k]); this.blockSleep(K.bodyB[k]); break; }
        }
      }
    }
    // Minimum sleep time per island; kinematic bodies are their own island.
    for (let i = 0; i < n; i++) { const b = this.awake[i]; minT[b] = Infinity; fl[b] = 0; }
    for (let i = 0; i < n; i++) {
      const b = this.awake[i];
      const r = this.find(b);
      if (B.sleepTime[b] < minT[r]) minT[r] = B.sleepTime[b];
      if (!(B.flags[b] & BF_ALLOW_SLEEP)) fl[r] = 1;
    }
    // Islands touching a moving kinematic body stay awake.
    for (let ai = 0; ai < na; ai++) {
      const k = act[ai];
      if (!K.live[k] || !(K.flags[k] & KF_TOUCHING)) continue;
      const a = K.bodyA[k], b = K.bodyB[k];
      if (B.type[a] === BODY_KINEMATIC && B.sleepTime[a] < cfg.timeToSleep && B.type[b] === BODY_DYNAMIC && (B.flags[b] & BF_AWAKE)) fl[this.find(b)] = 1;
      if (B.type[b] === BODY_KINEMATIC && B.sleepTime[b] < cfg.timeToSleep && B.type[a] === BODY_DYNAMIC && (B.flags[a] & BF_AWAKE)) fl[this.find(a)] = 1;
    }
    for (let i = 0; i < n; i++) {
      const b = this.awake[i];
      const r = this.find(b);
      if (fl[r] || minT[r] < cfg.timeToSleep) continue;
      // Sleep: link into the island list headed by r.
      B.flags[b] &= ~BF_AWAKE;
        for (let k = 0; k < 6; k++) B.vel[6 * b + k] = 0;
      for (let k = 0; k < 3; k++) B.invMassVec[3 * b + k] = 0;
      for (let k = 0; k < 6; k++) B.invInertiaWorld[6 * b + k] = 0;
      if (B.type[b] === BODY_DYNAMIC) {
        B.islandNext[b] = B.islandHead[r];
        B.islandHead[r] = b;
        B.islandRoot[b] = r;
      }
    }
  }

  private find(x: number): number {
    const uf = this.uf;
    while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; }
    return x;
  }

  /** Internal (slots): joins the islands of two awake dynamic bodies (used by joints too). */
  union(a: number, b: number): void {
    const ra = this.find(a), rb = this.find(b);
    if (ra === rb) return;
    if (ra < rb) this.uf[rb] = ra; else this.uf[ra] = rb;
  }

  /**
   * Updates touching flags from this step's geometry and impulses and emits
   * begin, persist and end events. A speculative contact that stopped an
   * approaching body counts as touching: with velocity-scaled margins the
   * impact can happen while the gap is still open.
   */
  private contactEvents(): void {
    const K = this.contacts, C = this.colliders, B = this.bodies, M = K.mdata, ev = this.events;
    const persistAll = this.config.persistEvents;
    const act = this.activeContacts, na = this.activeContactCount;
    for (let ai = 0; ai < na; ai++) {
      const k = act[ai];
      if (!K.live[k]) continue;
      const f = K.flags[k];
      if (f & KF_SENSOR) continue;
      if (!(B.flags[K.bodyA[k]] & BF_AWAKE) && !(B.flags[K.bodyB[k]] & BF_AWAKE)) continue;
      // A pair without points that was and is not touching (most broad-phase
      // pairs in a pile): no impulse, no event, only the per-step reset.
      if (K.manifold[k] < 0 && (f & (KF_GEOM | KF_TOUCHING)) === 0) {
        if (this.lastInner) { K.stepImpulse[k] = 0; K.beginEvent[k] = -1; }
        continue;
      }
      let touching = (f & KF_GEOM) !== 0;
      if (!touching) {
        for (let m = K.manifold[k]; m >= 0 && !touching; m = K.mnext[m]) {
          const mo = m * MS, count = M[mo + M_COUNT];
          for (let j = 0; j < count; j++) if (M[mo + M_POINTS + j * PS + P_TOTAL] > 0) { touching = true; break; }
        }
      }
      const was = (f & KF_TOUCHING) !== 0;
      const a = K.colliderA[k], b = K.colliderB[k];
      // Impulse of this collision substep, summed over the fixed step.
      let total = 0;
      for (let m = K.manifold[k]; m >= 0; m = K.mnext[m]) {
        const mo = m * MS, count = M[mo + M_COUNT];
        for (let j = 0; j < count; j++) total += M[mo + M_POINTS + j * PS + P_TOTAL];
      }
      K.stepImpulse[k] += total;
      // A begin event raised earlier in this step reports the whole step's impulse.
      const be = K.beginEvent[k];
      if (be >= 0 && be < ev.count) ev.impulse[be] += total;
      if (touching && !was) {
        K.flags[k] = f | KF_TOUCHING;
        if ((C.flags[a] | C.flags[b]) & CF_EV_BEGIN) {
          const e = this.pushEvent(EVENT_CONTACT_BEGIN, a, b, K.bodyA[k], K.bodyB[k]);
          if (e >= 0) { this.fillEvent(e, k, M); ev.impulse[e] = total; K.beginEvent[k] = e; }
        }
      } else if (!touching && was) {
        K.flags[k] = f & ~KF_TOUCHING;
        this.emitEnd(k);
      } else if (touching && this.lastInner && (persistAll || ((C.flags[a] | C.flags[b]) & CF_EV_PERSIST))) {
        const e = this.pushEvent(EVENT_CONTACT_PERSIST, a, b, K.bodyA[k], K.bodyB[k]);
        if (e >= 0) { this.fillEvent(e, k, M); ev.impulse[e] = K.stepImpulse[k]; }
      }
      // Per-step accumulators start from zero next step.
      if (this.lastInner) { K.stepImpulse[k] = 0; K.beginEvent[k] = -1; }
    }
  }

  private fillEvent(e: number, k: number, M: Float64Array): void {
    const ev = this.events, K = this.contacts;
    let total = 0, deep = Infinity, speed = 0;
    for (let m = K.manifold[k]; m >= 0; m = K.mnext[m]) {
      const mo = m * MS, count = M[mo + M_COUNT];
      for (let j = 0; j < count; j++) {
        const p = mo + M_POINTS + j * PS;
        total += M[p + P_TOTAL];
        if (M[p + P_SPEED] > speed) speed = M[p + P_SPEED];
        if (M[p + P_SEP] < deep) {
          deep = M[p + P_SEP];
          ev.point[3 * e] = M[p]; ev.point[3 * e + 1] = M[p + 1]; ev.point[3 * e + 2] = M[p + 2];
          ev.normal[3 * e] = M[mo + M_NX]; ev.normal[3 * e + 1] = M[mo + M_NX + 1]; ev.normal[3 * e + 2] = M[mo + M_NX + 2];
        }
      }
    }
    ev.impulse[e] = total;
    ev.speed[e] = speed;
  }

  // ---- output -----------------------------------------------------------------------

  /** Writes one body's origin xyz and quaternion xyzw. A dead handle leaves out untouched. */
  writePose(body: number, out: Float32Array | Float64Array, interpolate = false): boolean {
    const slot = this.slotOf(body);
    if (slot < 0) return false;
    if (out.length < 7) fail('physics writePose: output needs seven numbers');
    this.writeSlotPose(slot, out, 0, interpolate);
    return true;
  }

  private writeSlotPose(b: number, out: Float32Array | Float64Array, o: number, interpolate: boolean): void {
    const B = this.bodies, a = this.scalars[S_ALPHA];
    let px = B.pos[3 * b], py = B.pos[3 * b + 1], pz = B.pos[3 * b + 2];
    let qx = B.rot[4 * b], qy = B.rot[4 * b + 1], qz = B.rot[4 * b + 2], qw = B.rot[4 * b + 3];
    if (interpolate && (B.flags[b] & BF_AWAKE)) {
      const ppx = B.prevPos[3 * b], ppy = B.prevPos[3 * b + 1], ppz = B.prevPos[3 * b + 2];
      px = ppx + (px - ppx) * a; py = ppy + (py - ppy) * a; pz = ppz + (pz - ppz) * a;
      let rx = B.prevRot[4 * b], ry = B.prevRot[4 * b + 1], rz = B.prevRot[4 * b + 2], rw = B.prevRot[4 * b + 3];
      if (rx * qx + ry * qy + rz * qz + rw * qw < 0) { rx = -rx; ry = -ry; rz = -rz; rw = -rw; }
      qx = rx + (qx - rx) * a; qy = ry + (qy - ry) * a; qz = rz + (qz - rz) * a; qw = rw + (qw - rw) * a;
      const l = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
      qx /= l; qy /= l; qz /= l; qw /= l;
    }
    const lx = B.localCom[3 * b], ly = B.localCom[3 * b + 1], lz = B.localCom[3 * b + 2];
    const tx = 2 * (qy * lz - qz * ly), ty = 2 * (qz * lx - qx * lz), tz = 2 * (qx * ly - qy * lx);
    out[o] = px - (lx + qw * tx + (qy * tz - qz * ty));
    out[o + 1] = py - (ly + qw * ty + (qz * tx - qx * tz));
    out[o + 2] = pz - (lz + qw * tz + (qx * ty - qy * tx));
    out[o + 3] = qx; out[o + 4] = qy; out[o + 5] = qz; out[o + 6] = qw;
  }

  /**
   * Writes body transforms for rendering, a bulk contract like Scene's
   * `transforms`: for each body slot s (slotOf(handle)) in [0, returned
   * count), origin xyz and quaternion xyzw at out[offset + s·stride]. Free
   * slots are skipped (their floats keep what they held). With `interpolate`,
   * poses blend from the previous fixed step by `alpha`. Returns the number of
   * body slots (one past the highest slot ever used).
   */
  writeTransforms(out: Float32Array | Float64Array, stride = 7, offset = 0, interpolate = false): number {
    const B = this.bodies, high = B.high;
    for (let b = 0; b < high; b++) {
      if (!B.live[b]) continue;
      const o = offset + b * stride;
      if (o + 7 > out.length) break;
      this.writeSlotPose(b, out, o, interpolate);
    }
    return high;
  }

  /**
   * Writes 3×4 row-major model matrices (ARCHITECTURE §2 GPU layout) of the
   * listed body handles: out[offset + i·12 ..] for bodies[i]. A dead handle's
   * 12 floats are left as they were.
   */
  writeMatrices(bodies: ArrayLike<number>, count: number, out: Float32Array | Float64Array, offset = 0): void {
    const B = this.bodies, t = this.tmp;
    for (let i = 0; i < count; i++) {
      const b = this.slotOf(bodies[i]);
      if (b < 0) continue;
      const o = offset + 12 * i;
      quatToMat3(B.rot, 4 * b, t, 4);
      this.originOf(b, t, 0);
      out[o] = t[4]; out[o + 1] = t[5]; out[o + 2] = t[6]; out[o + 3] = t[0];
      out[o + 4] = t[7]; out[o + 5] = t[8]; out[o + 6] = t[9]; out[o + 7] = t[1];
      out[o + 8] = t[10]; out[o + 9] = t[11]; out[o + 10] = t[12]; out[o + 11] = t[2];
    }
  }

  // ---- determinism ----------------------------------------------------------------

  /** 32-bit hash of body poses, velocities, sleep states and live water volumes. */
  hash(): number {
    const B = this.bodies, high = B.high;
    let h = 2166136261;
    h = hashWords(h, this.hashViews[0], 0, 6 * high);
    h = hashWords(h, this.hashViews[1], 0, 8 * high);
    h = hashWords(h, this.hashViews[2], 0, 12 * high);
    for (let b = 0; b < high; b++) h = Math.imul(h ^ (B.live[b] | (B.flags[b] << 1)), 16777619);
    const W = this.waters;
    if (W !== null && W.count > 0) h = W.hash(h, high);
    if (W !== null && W.timeVarying) h = hashWords(h, this.hashViews[3], 2 * S_TIME, 2 * (S_TIME + 1));
    return h >>> 0;
  }

  /**
   * Copies the complete simulation state into `out`, or into a new buffer when `out` is omitted, and returns it. Pass
   * an `out` of at least snapshotSize bytes to avoid allocating; a larger one is fine. snapshotSize grows when the
   * contact storage grows, and when the world makes its joint store (the first createJoint or prepareJoints) or its
   * water store (the first createWaterVolume or prepareWater): a buffer made ahead of those must be made again.
   */
  snapshot(out?: Uint8Array): Uint8Array {
    if (this.queue.inListener) notInListener('snapshot');
    const size = this.snapshotSize;
    const buf = out ?? new Uint8Array(size);
    if (buf.byteLength < size) fail(`physics snapshot: buffer of ${buf.byteLength} bytes, need ${size}`);
    const K = this.contacts;
    const J = this.joints, W = this.waters;
    put32(buf, 0, SNAP_MAGIC); put32(buf, 4, SNAP_LAYOUT); put32(buf, 8, (J !== null ? SNAP_JOINTS : 0) | (W !== null ? SNAP_WATER : 0));
    put32(buf, 12, K.capacity); put32(buf, 16, K.manifoldCapacity); put32(buf, 20, 0);
    // The blocks always in this order, whatever order the stores were made in: the base, the joints, the water.
    let o = SNAP_HEADER;
    this.state.snapshot(buf, o); o += this.state.byteLength;
    if (J !== null) { J.registry.snapshot(buf, o); o += J.registry.byteLength; J.keep(buf); }
    if (W !== null) { W.registry.snapshot(buf, o); W.keep(buf); }
    // The same buffer taken again (a rollback ring) reuses its array: no allocation once the ring is full.
    const high = this.bodies.high, kept = this.snapObjs.get(buf);
    if (kept !== undefined && kept.length === high) for (let i = 0; i < high; i++) kept[i] = this._objs[i];
    else this.snapObjs.set(buf, this._objs.slice(0, high));
    return buf;
  }
  /**
   * Bytes a snapshot of the world takes now. It grows when the contact storage grows, with the first joint (or
   * prepareJoints) and with the first water volume (or prepareWater).
   */
  get snapshotSize(): number { return SNAP_HEADER + this.state.byteLength + (this.joints?.registry.byteLength ?? 0) + (this.waters?.registry.byteLength ?? 0); }

  /**
   * Restores a snapshot taken from this world (same shapes). Throws before anything changes when `buf` is not a
   * snapshot of this layout, or is shorter than the state it describes; a longer buffer is fine.
   * To recover the original body, joint and water volume objects, pass the same Uint8Array to the same world.
   * With a copy or another view, objects are matched by id.
   */
  restore(buf: Uint8Array): void {
    if (this.queue.inListener) notInListener('restore');
    if (buf.byteLength < SNAP_HEADER || get32(buf, 0) !== SNAP_MAGIC || get32(buf, 4) !== SNAP_LAYOUT) {
      fail(`physics restore: not a snapshot of layout ${SNAP_LAYOUT}, the one this version reads`);
    }
    const stores = get32(buf, 8), cap = get32(buf, 12), mcap = get32(buf, 16);
    const K = this.contacts;
    if ((stores & ~(SNAP_JOINTS | SNAP_WATER)) !== 0 || !(cap >= 1 && mcap >= 1)) fail('physics restore: snapshot does not match this world');
    const base = this.state.byteLength - K.bytesAt(K.capacity, K.manifoldCapacity) + K.bytesAt(cap, mcap) -
      PairTable.bytesAt(K.capacity) + PairTable.bytesAt(cap);
    const J = this.joints, W = this.waters;
    if ((stores & SNAP_JOINTS) !== 0 && J === null) fail('physics restore: the snapshot has joints and this world has none yet; call prepareJoints(world) before restore');
    if ((stores & SNAP_WATER) !== 0 && W === null) fail('physics restore: the snapshot has water and this world has none yet; call prepareWater(world) before restore');
    const size = SNAP_HEADER + base + (J !== null && (stores & SNAP_JOINTS) !== 0 ? J.registry.byteLength : 0) + (W !== null && (stores & SNAP_WATER) !== 0 ? W.registry.byteLength : 0);
    if (buf.byteLength < size) fail('physics restore: snapshot does not match this world');
    // A smaller capacity can pass the length check but shift every later array. Compare the header with the
    // capacities stored in the contact block itself (native byte order, possibly an unaligned buffer view).
    const meta = new DataView(buf.buffer, buf.byteOffset + SNAP_HEADER + K.metaOffset(cap), K.meta.byteLength);
    if (meta.getInt32(12, LITTLE_ENDIAN) !== cap || meta.getInt32(16, LITTLE_ENDIAN) !== mcap) {
      fail('physics restore: snapshot does not match this world');
    }
    if (cap !== K.capacity) { K.resizeContacts(cap); this.pairs.resize(cap, false); }
    if (mcap !== K.manifoldCapacity) { K.resizeManifolds(mcap); this.solver.resize(mcap); if (this.manifoldList.length < mcap) this.manifoldList = new Int32Array(mcap); }
    let at = SNAP_HEADER;
    this.state.restore(buf, at); at += base;
    if (J !== null && (stores & SNAP_JOINTS) !== 0) { J.registry.restore(buf, at); at += J.registry.byteLength; } else J?.reset();
    if (W !== null && (stores & SNAP_WATER) !== 0) W.registry.restore(buf, at); else W?.reset();
    this.events.clear();
    // Each live body gets back the object that had its handle: a body removed after the snapshot comes back with the
    // object the game holds, and a body made after it is gone, so its object reads dead.
    const H = this.bodies.handle, objs = this._objs, held = this.snapObjs.get(buf);
    for (let s = 0; s < this.bodies.high; s++) {
      const h = H[s];
      if (h === 0) continue;
      // The snapshot's own object first: the object of now can carry the same handle number and be another.
      const was = held?.[s] ?? null, o = objs[s];
      objs[s] = was !== null && was.id === h ? was : o !== null && o.id === h ? o : new Body(this, h, s);
    }
    for (let s = 0; s < this.bodies.high; s++) if (H[s] !== 0) this.storeOrigin(s);
    if (J !== null) J.revive(this, buf);
    if (W !== null) W.revive(this, buf);
  }

  get stats(): WorldStats {
    let awake = 0;
    const B = this.bodies;
    for (let b = 0; b < B.high; b++) if (B.live[b] && (B.flags[b] & BF_AWAKE)) awake++;
    return {
      bodies: B.count, awakeBodies: awake, colliders: this.colliders.count, contacts: this.contacts.count,
      manifolds: this.contacts.mmeta[1], constraints: this.solver.count, joints: this.joints?.count ?? 0,
      overflow: this.overflowCount[0], steps: this.lastSteps,
      generationWraps: B.meta[3] + this.colliders.meta[3] + (this.joints?.meta[3] ?? 0),
    };
  }

  /**
   * Iterates the live contacts of a body: returns the next edge (start with
   * −2; −1 ends, and a dead handle gives −1 at once). Edge e is contact
   * e >> 1 of the `contacts` store, whose entries name slots.
   */
  nextContactEdge(body: number, edge: number): number {
    if (edge !== -2) return this.contacts.edgeNext[edge];
    const b = this.slotOf(body);
    return b < 0 ? -1 : this.bodies.contactHead[b];
  }
}


// ---- body objects ------------------------------------------------------------------

/** A point or direction of a contact, in world units. */
export interface ContactVector {
  /** World x, m for a point, unit length for a normal. */
  x: number;
  /** World y, as x. */
  y: number;
  /** World z, as x. */
  z: number;
}

/**
 * What a body listener gets: one record for every call, so copy what you keep. `normal` points from the body whose
 * listener runs to `other`. `speed`, `impulse`, `point` and `normal` are filled for `contact`; the other events give
 * zeros.
 */
export interface ContactHit {
  /** The other body; null when it was removed before the listeners ran. */
  readonly other: Body | null;
  /** Approach speed along the normal when the contact began (m/s). */
  readonly speed: number;
  /** Total normal impulse over the fixed step (N·s). */
  readonly impulse: number;
  /** A world point of the contact, m, when it began; 0, 0, 0 for `contactEnd`, `enter` and `exit`. */
  readonly point: Readonly<ContactVector>;
  /** Unit normal from this body towards the other when the contact began; 0, 0, 0 for `contactEnd`, `enter` and `exit`. */
  readonly normal: Readonly<ContactVector>;
}

class ContactHitRecord implements ContactHit {
  other: Body | null = null;
  speed = 0;
  impulse = 0;
  readonly point: ContactVector = { x: 0, y: 0, z: 0 };
  readonly normal: ContactVector = { x: 0, y: 0, z: 0 };
}

const BODY_TYPE_NAMES: readonly BodyType[] = ['static', 'kinematic', 'dynamic'];

/** What `body.on()` listens to. `contact` and `contactEnd` are solid pairs, `enter` and `exit` sensors. */
export type BodyEvent = 'contact' | 'contactEnd' | 'enter' | 'exit';
const BODY_EVENTS: readonly BodyEvent[] = ['contact', 'contactEnd', 'enter', 'exit'];
/** Listener list of each EVENT_* type, by type: begin, end, sensor enter, sensor exit; −1 for the rest. */
const LISTENED = [-1, 0, -1, 1, 2, 3];

/**
 * Euler angles in radians to a quaternion in out[0..4): quat.fromEuler's product, with the physics module's
 * deterministic sine and cosine (the step's results must be the same bits in every JavaScript engine).
 */
function eulerQuat(q: Float64Array, x: number, y: number, z: number, order: EulerOrder): Float64Array {
  if (order !== 'XYZ' && order !== 'XZY' && order !== 'YXZ' && order !== 'YZX' && order !== 'ZXY' && order !== 'ZYX') {
    fail(`physics: rotation order ${String(order)} is not one of XYZ, YXZ, ZXY, ZYX, YZX, XZY`);
  }
  q[0] = 0; q[1] = 0; q[2] = 0; q[3] = 1;
  for (let i = 0; i < 3; i++) {
    const axis = order.charCodeAt(i) - 88, rad = axis === 0 ? x : axis === 1 ? y : z;
    const next = (axis + 1) % 3, last = (axis + 2) % 3;
    const along = q[axis], u = q[next], v = q[last], w = q[3], sn = dsin(rad / 2), cs = dcos(rad / 2);
    q[3] = w * cs - along * sn; q[axis] = along * cs + w * sn; q[next] = u * cs + v * sn; q[last] = v * cs - u * sn;
  }
  return q;
}
const scratch = new Float64Array(4);

/** x, y and z of a body vector; a write changes the body at once. */
export interface BodyVector {
  /** World x: m for position, m/s for velocity, rad/s for angular velocity. */
  x: number;
  /** World y, in the unit of x. */
  y: number;
  /** World z, in the unit of x. */
  z: number;
  /** Writes all three at once. */
  set(x: number, y: number, z: number): void;
  /** Copies x, y and z into out at offset; returns out. */
  toArray<T extends { [i: number]: number }>(out: T, offset?: number): T;
}

// Snapshot header: six little-endian 32-bit words. The magic and the layout number come first, so a buffer of another
// layout is refused before anything is read from it; then the stores present (a joint block, a water block), the contact
// and manifold capacities the state was taken with, and a zero word that keeps the blocks 8-byte aligned.
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const SNAP_HEADER = 24, SNAP_MAGIC = 0x5033445a /* ZD3P */, SNAP_LAYOUT = 1, SNAP_JOINTS = 1, SNAP_WATER = 2;
function put32(b: Uint8Array, o: number, v: number): void { b[o] = v & 255; b[o + 1] = (v >>> 8) & 255; b[o + 2] = (v >>> 16) & 255; b[o + 3] = v >>> 24; }
function get32(b: Uint8Array, o: number): number { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

function notInListener(what: string): never {
  return fail(`physics: ${what}() inside a contact listener is too early. Call it after the step returns`);
}

/** The one check behind every read and write of a body object: its slot still holds this object and its handle. */
function live(b: Body): boolean { const s = b.slot; return b._objs[s] === b && b._H[s] === b.id; }

// The view reads are flat (one small call deep) on purpose: an engine inlines them into the game's loop, and a double
// returned from a call that is not inlined is boxed, an allocation for every read. The origin is kept in the store
// (bodies.origin), so a body off its centre of mass reads it with one load too.
function origin(b: Body, i: number): number { return live(b) ? b._org[3 * b.slot + i] : 0; }

class BodyPosition implements BodyVector {
  readonly #b: Body;
  constructor(b: Body) { this.#b = b; }
  get x(): number { return origin(this.#b, 0); }
  get y(): number { return origin(this.#b, 1); }
  get z(): number { return origin(this.#b, 2); }
  set x(v: number) { const b = this.#b; b._place(v, origin(b, 1), origin(b, 2)); }
  set y(v: number) { const b = this.#b; b._place(origin(b, 0), v, origin(b, 2)); }
  set z(v: number) { const b = this.#b; b._place(origin(b, 0), origin(b, 1), v); }
  set(x: number, y: number, z: number): void { this.#b._place(x, y, z); }
  toArray<T extends { [i: number]: number }>(out: T, offset = 0): T { const b = this.#b; out[offset] = origin(b, 0); out[offset + 1] = origin(b, 1); out[offset + 2] = origin(b, 2); return out; }
}

function vel(b: Body, i: number): number { return live(b) ? b._vel[6 * b.slot + i] : 0; }
function rot(b: Body, i: number): number { return live(b) ? b._rot[4 * b.slot + i] : 0; }

class BodyVelocity implements BodyVector {
  readonly #b: Body;
  readonly #k: number;
  /** k: 0 linear, 3 angular. */
  constructor(b: Body, k: number) { this.#b = b; this.#k = k; }
  get x(): number { return vel(this.#b, this.#k); }
  get y(): number { return vel(this.#b, this.#k + 1); }
  get z(): number { return vel(this.#b, this.#k + 2); }
  set x(v: number) { this.#b._velocityAxis(this.#k, v); }
  set y(v: number) { this.#b._velocityAxis(this.#k + 1, v); }
  set z(v: number) { this.#b._velocityAxis(this.#k + 2, v); }
  set(x: number, y: number, z: number): void { this.#b._velocity(this.#k, x, y, z); }
  toArray<T extends { [i: number]: number }>(out: T, offset = 0): T { const b = this.#b, k = this.#k; out[offset] = vel(b, k); out[offset + 1] = vel(b, k + 1); out[offset + 2] = vel(b, k + 2); return out; }
}

/** The body's rotation as a unit quaternion; a write turns the body about its origin at once. */
export interface BodyQuaternion {
  /** x of the unit quaternion. */
  readonly x: number;
  /** y of the unit quaternion. */
  readonly y: number;
  /** z of the unit quaternion. */
  readonly z: number;
  /** w of the unit quaternion. */
  readonly w: number;
  /** Turns the body to this rotation; it is normalized. */
  set(x: number, y: number, z: number, w: number): void;
  /** Copies x, y, z and w into out at offset; returns out. */
  toArray<T extends { [i: number]: number }>(out: T, offset?: number): T;
}

class BodyRotationQuat implements BodyQuaternion {
  readonly #b: Body;
  constructor(b: Body) { this.#b = b; }
  get x(): number { return rot(this.#b, 0); }
  get y(): number { return rot(this.#b, 1); }
  get z(): number { return rot(this.#b, 2); }
  get w(): number { return rot(this.#b, 3); }
  set(x: number, y: number, z: number, w: number): void { this.#b._turn(x, y, z, w); }
  toArray<T extends { [i: number]: number }>(out: T, offset = 0): T { const b = this.#b; for (let i = 0; i < 4; i++) out[offset + i] = rot(b, i); return out; }
}

const ONE_ANGLE = 'physics: a body\'s rotation is written by the simulation, so one angle of it cannot be read or written; read body.quaternion, or write all three angles with body.rotation.set(x, y, z)';

/** Angles in radians. The simulation writes the rotation, so only set() works; read `quaternion`. */
export interface BodyRotation {
  /** Throws: a body does not keep its angles. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  set(x: number, y: number, z: number, order?: EulerOrder): void;
}

class BodyAngles implements BodyRotation {
  readonly #b: Body;
  constructor(b: Body) { this.#b = b; }
  get x(): number { return fail(ONE_ANGLE); }
  get y(): number { return fail(ONE_ANGLE); }
  get z(): number { return fail(ONE_ANGLE); }
  set(x: number, y: number, z: number, order: EulerOrder = 'XYZ'): void {
    const q = eulerQuat(scratch, x, y, z, order);
    this.#b._turn(q[0], q[1], q[2], q[3]);
  }
}

/**
 * A body of a physics world, as `world.createBody()` returns it. It answers for its body while the body lives
 * (`alive`); after `remove()`, after the body's slot is reused, and for a body that restore() took away, reads give
 * zeros and writes do nothing. `id` is the handle that events, queries, joints and writeTransforms use.
 */
export class Body {
  /** The world the body is in. */
  readonly world: World;
  /** The body's handle in events, joints, writeTransforms and the stores; `world.body(id)` gives this object back. */
  readonly id: number;
  /** @internal */
  readonly slot: number;
  /** Yours: the engine never reads it. Put the game's own object here, an enemy or a pickup, to reach it from `hit.other`. @default null */
  userData: unknown = null;
  /** @internal Listeners by BODY_EVENTS index, or null. */
  _on: (((hit: ContactHit) => void)[] | null)[] | null = null;
  #position: BodyPosition | null = null;
  #velocity: BodyVelocity | null = null;
  #angular: BodyVelocity | null = null;
  #quaternion: BodyRotationQuat | null = null;
  #rotation: BodyAngles | null = null;
  // The world's body arrays, which keep their identity for the world's life (maxBodies is fixed), held here so that a
  // read is a few loads deep.
  /** @internal */ readonly _objs: (Body | null)[];
  /** @internal */ readonly _H: Int32Array;
  /** @internal */ readonly _org: Float64Array;
  /** @internal */ readonly _vel: Float64Array;
  /** @internal */ readonly _rot: Float64Array;

  /** @internal */
  constructor(world: World, id: number, slot: number) {
    this.world = world; this.id = id; this.slot = slot;
    const B = world.bodies;
    this._objs = world._objs; this._H = B.handle; this._org = B.origin; this._vel = B.vel; this._rot = B.rot;
  }

  /** Whether the body is still in its world: false after remove(), and for a body that restore() took away. */
  get alive(): boolean { return live(this); }

  /** World position of the body origin, m; a write teleports the body and wakes it. Reads 0 once dead. */
  get position(): BodyVector { return this.#position ??= new BodyPosition(this); }
  /** Linear velocity of the centre of mass, m/s; a write wakes the body unless it is zero. Reads 0 once dead. */
  get velocity(): BodyVector { return this.#velocity ??= new BodyVelocity(this, 0); }
  /** Angular velocity about the world axes, rad/s; a write wakes the body unless it is zero. Reads 0 once dead. */
  get angularVelocity(): BodyVector { return this.#angular ??= new BodyVelocity(this, 3); }
  /** Turn of the body as a unit quaternion x, y, z, w; a write turns the body about its origin and wakes it. */
  get quaternion(): BodyQuaternion { return this.#quaternion ??= new BodyRotationQuat(this); }
  /** Angles in radians, written only: `rotation.set(x, y, z, order?)`. Reading one angle throws; read `quaternion`. */
  get rotation(): BodyRotation { return this.#rotation ??= new BodyAngles(this); }

  /** How the body moves; 'static' once dead. */
  get type(): BodyType { return this.alive ? BODY_TYPE_NAMES[this.world.bodies.type[this.slot]] : 'static'; }
  /** Mass, kg; 0 for static and kinematic bodies and once dead. */
  get mass(): number { return read(this, this.world.bodies.mass); }
  /** False while the body sleeps. Setting true wakes its island; false puts it to sleep (when sleeping is allowed). */
  get awake(): boolean { return this.alive && (this.world.bodies.flags[this.slot] & BF_AWAKE) !== 0; }
  set awake(on: boolean) { if (!this.alive) return; if (on) this.world.wake(this.slot); else this.world._sleepBody(this.slot); }
  /** Multiplies the world's gravity for this body; a write wakes it. */
  get gravityScale(): number { return read(this, this.world.bodies.gravityScale); }
  set gravityScale(s: number) { if (this.alive) this.world._setGravityScale(this.slot, s); }
  /** Linear damping, 1/s, 0 or more. */
  get linearDamping(): number { return read(this, this.world.bodies.linearDamping); }
  set linearDamping(d: number) { if (this.alive) this.world.bodies.linearDamping[this.slot] = d; }
  /** Angular damping, 1/s, 0 or more. */
  get angularDamping(): number { return read(this, this.world.bodies.angularDamping); }
  set angularDamping(d: number) { if (this.alive) this.world.bodies.angularDamping[this.slot] = d; }
  /** LOCK_* bits: world axes the body cannot move along or turn about; a write zeroes their velocity and wakes the body. */
  get locks(): number { return read(this, this.world.bodies.locks); }
  set locks(l: number) { if (this.alive) this.world._setLocks(this.slot, l); }
  /** Continuous collision against every body, for fast small things (the `ccd` of createBody). */
  get ccd(): boolean { return this.alive && (this.world.bodies.flags[this.slot] & BF_BULLET) !== 0; }
  set ccd(on: boolean) { if (this.alive) this.world._setBullet(this.slot, on); }

  /** Changes the velocity at once by an impulse x, y, z (N·s) at a world point (m; the centre of mass when omitted), and wakes the body. */
  applyImpulse(x: number, y: number, z: number, point?: ArrayLike<number>): void {
    // development only {
    if (x - x !== 0 || y - y !== 0 || z - z !== 0 || point !== undefined && (point[0] - point[0] !== 0 || point[1] - point[1] !== 0 || point[2] - point[2] !== 0)) fail(`physics: body.applyImpulse takes finite numbers, got ${x}, ${y}, ${z}`);
    // } development only
    if (this.alive) this.world._applyImpulse(this.slot, x, y, z, point);
  }
  /** Adds a force x, y, z (N) to the next fixed step at a world point (m; the centre of mass when omitted), and wakes the body. */
  applyForce(x: number, y: number, z: number, point?: ArrayLike<number>): void {
    // development only {
    if (x - x !== 0 || y - y !== 0 || z - z !== 0 || point !== undefined && (point[0] - point[0] !== 0 || point[1] - point[1] !== 0 || point[2] - point[2] !== 0)) fail(`physics: body.applyForce takes finite numbers, got ${x}, ${y}, ${z}`);
    // } development only
    if (this.alive) this.world._applyForce(this.slot, x, y, z, point);
  }
  /** Adds a torque about the world axes (N·m) to the next fixed step, and wakes the body. */
  applyTorque(x: number, y: number, z: number): void {
    // development only {
    if (x - x !== 0 || y - y !== 0 || z - z !== 0) fail(`physics: body.applyTorque takes finite numbers, got ${x}, ${y}, ${z}`);
    // } development only
    if (this.alive) this.world._applyTorque(this.slot, x, y, z);
  }
  /** Changes the angular velocity at once by an angular impulse about the world axes (N·m·s), and wakes the body. */
  applyAngularImpulse(x: number, y: number, z: number): void {
    // development only {
    if (x - x !== 0 || y - y !== 0 || z - z !== 0) fail(`physics: body.applyAngularImpulse takes finite numbers, got ${x}, ${y}, ${z}`);
    // } development only
    if (this.alive) this.world._applyAngularImpulse(this.slot, x, y, z);
  }
  /** For a kinematic body: sets the velocities that bring its origin to `position` (m) and its turn to `quaternion` (null keeps it) after `dt` s. */
  moveKinematic(position: ArrayLike<number>, quaternion: ArrayLike<number> | null, dt: number): void { if (this.alive) this.world._moveKinematic(this.slot, position, quaternion, dt); }

  /** Adds a collider and returns its id (the `collider` of hits and events). */
  addCollider(def: ColliderDef): number {
    if (!this.alive) fail('physics: addCollider on a removed body');
    return this.world._addCollider(this.slot, def);
  }
  /** Removes one of this body's colliders. False when the id is not a live collider of this body. */
  removeCollider(id: number): boolean { return this.hasCollider(id) && this.world._removeCollider(id); }
  /**
   * Removes several of this body's colliders as removeCollider would one after another, but updates the mass and the
   * boxes once. Ids that are not live colliders of this body are ignored. Returns how many it removed.
   */
  removeColliders(ids: Iterable<number>): number { return this.alive ? this.world._removeColliders(this.slot, ids) : 0; }
  /** True while `id` is a live collider of this body. */
  hasCollider(id: number): boolean {
    const w = this.world, c = w.colliderSlotOf(id);
    return c >= 0 && this.alive && w.colliders.body[c] === this.slot;
  }

  /** Removes the body with its colliders, contacts and joints. False when it was already gone. */
  remove(): boolean {
    if (!this.alive) return false;
    this.world._destroyBody(this.slot);
    return true;
  }

  /**
   * Calls `fn` after the fixed step in which this body starts (`contact`) or stops (`contactEnd`) touching another,
   * or enters (`enter`) or leaves (`exit`) a sensor; for a sensor's body, when something enters or leaves it.
   */
  on(event: BodyEvent, fn: (hit: ContactHit) => void): void {
    const k = eventIndex(event), on = this._on ??= [null, null, null, null], list = on[k];
    // A new array, so that a listener added while the lists run is heard from the next event on.
    on[k] = list === null ? [fn] : [...list, fn];
    this.world._listen();
  }
  /** Removes a listener added with on(). */
  off(event: BodyEvent, fn: (hit: ContactHit) => void): void {
    const k = eventIndex(event), list = this._on?.[k];
    if (!list) return;
    const rest = list.filter(f => f !== fn);
    this._on![k] = rest.length ? rest : null;
  }

  /** @internal */
  _place(x: number, y: number, z: number): void {
    // development only {
    if (x - x !== 0 || y - y !== 0 || z - z !== 0) fail(`physics: body.position takes finite numbers, got ${x}, ${y}, ${z}`);
    // } development only
    if (this.alive) this.world._setPose(this.slot, x, y, z, false, 0, 0, 0, 1);
  }
  /** @internal Turns about the origin. */
  _turn(qx: number, qy: number, qz: number, qw: number): void {
    // development only {
    if (qx - qx !== 0 || qy - qy !== 0 || qz - qz !== 0 || qw - qw !== 0) fail(`physics: body.quaternion and body.rotation take finite numbers, got ${qx}, ${qy}, ${qz}, ${qw}`);
    // } development only
    if (!this.alive) return;
    const w = this.world, s = this.slot;
    const O = this._org;
    w._setPose(s, O[3 * s], O[3 * s + 1], O[3 * s + 2], true, qx, qy, qz, qw);
  }
  /** @internal */
  _velocityAxis(i: number, v: number): void {
    // development only {
    if (v - v !== 0) fail(`physics: body.${i < 3 ? 'velocity' : 'angularVelocity'} takes finite numbers, got ${v}`);
    // } development only
    if (this.alive) this.world._setVelocityAxis(this.slot, i, v);
  }
  /** @internal */
  _velocity(k: number, x: number, y: number, z: number): void {
    // development only {
    if (x - x !== 0 || y - y !== 0 || z - z !== 0) fail(`physics: body.${k === 0 ? 'velocity' : 'angularVelocity'} takes finite numbers, got ${x}, ${y}, ${z}`);
    // } development only
    if (!this.alive) return;
    if (k === 0) this.world._setLinearVelocity(this.slot, x, y, z); else this.world._setAngularVelocity(this.slot, x, y, z);
  }
}

/** A body's entry in one of the world's body arrays, 0 once the body is gone. */
function read(b: Body, a: ArrayLike<number>): number { return live(b) ? a[b.slot] : 0; }

/** Index of a body event name in BODY_EVENTS; throws for a name it does not know. */
function eventIndex(event: BodyEvent): number {
  const k = BODY_EVENTS.indexOf(event);
  if (k < 0) fail(`physics: body.on() knows 'contact', 'contactEnd', 'enter' and 'exit', not '${String(event)}'`);
  return k;
}

export { SHAPE_BOX, SHAPE_CAPSULE, SHAPE_CYLINDER, SHAPE_HULL };
