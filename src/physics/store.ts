// Structure-of-arrays storage for bodies, colliders, contacts and manifolds.
// Slots are recycled through free lists, never compacted, so iteration order
// is a pure function of history. Bodies and colliders (and joints, joints.ts)
// are handed to the game as handles of ARCHITECTURE §15's shape
// (src/core/handle.ts): slot and generation in one small integer. Each slot
// keeps its live handle (0 while free) and the generation of its current or
// next handle; freeing a slot bumps the generation, so a handle kept after its
// body was destroyed never matches the slot's handle again (until the
// generation wraps after genLimit reuses of that slot, counted in meta).
// Everything inside the module, the step included, works on slots.

import { fail } from '../core/assert.ts';
import type { HandleSplit } from '../core/handle.ts';
import { nextGeneration } from '../core/handle-slots.ts';
import type { StateArray, StateRegistry } from './state.ts';
import type { Shape } from './shapes.ts';

export const BODY_STATIC = 0;
export const BODY_KINEMATIC = 1;
export const BODY_DYNAMIC = 2;

export const BF_AWAKE = 1;
export const BF_ALLOW_SLEEP = 2;
export const BF_CCD = 4;
export const BF_GYRO = 8;
export const BF_BULLET = 16;

export const LOCK_TX = 1, LOCK_TY = 2, LOCK_TZ = 4, LOCK_RX = 8, LOCK_RY = 16, LOCK_RZ = 32;

export class BodyStore {
  readonly capacity: number;
  readonly live: Uint8Array;
  readonly type: Uint8Array;
  readonly flags: Uint8Array;
  readonly locks: Uint8Array;
  /** Centre of mass, world. */
  readonly pos: Float64Array;
  readonly rot: Float64Array;
  /** Pose at the start of the last fixed step, for interpolation. */
  readonly prevPos: Float64Array;
  readonly prevRot: Float64Array;
  /** vx, vy, vz, ωx, ωy, ωz */
  readonly vel: Float64Array;
  /** Accumulated force and torque, cleared after each fixed step. */
  readonly force: Float64Array;
  /** Centre of mass in the body frame. */
  readonly localCom: Float64Array;
  readonly mass: Float64Array;
  readonly invMass: Float64Array;
  /** Per-axis inverse mass with translation locks; zero unless awake and dynamic. */
  readonly invMassVec: Float64Array;
  readonly inertia: Float64Array;
  readonly invInertia: Float64Array;
  /** World inverse inertia with rotation locks; zero unless awake and dynamic. */
  readonly invInertiaWorld: Float64Array;
  readonly linearDamping: Float64Array;
  readonly angularDamping: Float64Array;
  readonly gravityScale: Float64Array;
  readonly sleepThreshold: Float64Array;
  readonly sleepTime: Float64Array;
  /** Largest distance from the centre of mass to any collider surface. */
  readonly extent: Float64Array;
  /** Smallest collider thickness (Shape.thickness) of the body. */
  readonly thickness: Float64Array;
  /** Pose where the body last started being slow; sleep needs it to stay near this pose. */
  readonly quietPos: Float64Array;
  readonly quietRot: Float64Array;
  /** How long overlap has kept the body from sleeping (it gives up after 2 s). */
  readonly blockedTime: Float64Array;
  /** Speculative contact distance for the coming step. */
  readonly spec: Float64Array;
  readonly colliderHead: Int32Array;
  readonly contactHead: Int32Array;
  readonly jointHead: Int32Array;
  /** Sleeping islands: members form a list from islandHead[root] through islandNext. */
  readonly islandRoot: Int32Array;
  readonly islandNext: Int32Array;
  readonly islandHead: Int32Array;
  readonly nextFree: Int32Array;
  /** User mass (0 = from shapes) and centre-of-mass override (flag in massOverride[1]: 1 = set). */
  readonly massOverride: Float64Array;
  readonly comOverride: Float64Array;
  /** [high, freeHead, count, generation wraps] */
  readonly meta: Int32Array;
  /** Position and rotation change during the current step (dp, dθ), scratch. */
  readonly delta: Float64Array;
  /**
   * Body origin, world: what originOf gives, kept so that a position read is one load. Written where a pose becomes
   * final (World.storeOrigin); derived, so outside the snapshot and the hash.
   */
  readonly origin: Float64Array;
  /** The live handle of each slot (src/core/handle.ts), 0 while the slot is free. */
  readonly handle: Int32Array;
  /** Generation of the slot's current handle, or of its next one while the slot is free (1 … genLimit). */
  readonly gen: Int32Array;
  /** Footprint slices of each body for curved water surfaces (buoyancySlices), 1 to 4; read by the water volumes. */
  readonly slices: Uint8Array;
  readonly slotBits: number;
  readonly genLimit: number;

  constructor(reg: StateRegistry, n: number, split: HandleSplit) {
    this.capacity = n;
    this.slotBits = split.slotBits;
    this.genLimit = split.genLimit;
    this.live = reg.u8(n);
    this.type = reg.u8(n);
    this.flags = reg.u8(n);
    this.locks = reg.u8(n);
    this.pos = reg.f64(3 * n);
    this.rot = reg.f64(4 * n);
    this.prevPos = reg.f64(3 * n);
    this.prevRot = reg.f64(4 * n);
    this.vel = reg.f64(6 * n);
    this.force = reg.f64(6 * n);
    this.localCom = reg.f64(3 * n);
    this.mass = reg.f64(n);
    this.invMass = reg.f64(n);
    this.invMassVec = reg.f64(3 * n);
    this.inertia = reg.f64(6 * n);
    this.invInertia = reg.f64(6 * n);
    this.invInertiaWorld = reg.f64(6 * n);
    this.linearDamping = reg.f64(n);
    this.angularDamping = reg.f64(n);
    this.gravityScale = reg.f64(n);
    this.sleepThreshold = reg.f64(n);
    this.sleepTime = reg.f64(n);
    this.extent = reg.f64(n);
    this.thickness = reg.f64(n);
    this.quietPos = reg.f64(3 * n);
    this.quietRot = reg.f64(4 * n);
    this.blockedTime = reg.f64(n);
    this.spec = reg.f64(n);
    this.colliderHead = reg.i32(n, -1);
    this.contactHead = reg.i32(n, -1);
    this.jointHead = reg.i32(n, -1);
    this.islandRoot = reg.i32(n, -1);
    this.islandNext = reg.i32(n, -1);
    this.islandHead = reg.i32(n, -1);
    this.nextFree = reg.i32(n, -1);
    this.massOverride = reg.f64(2 * n);
    this.comOverride = reg.f64(3 * n);
    this.meta = reg.i32(4);
    this.meta[1] = -1;
    this.delta = new Float64Array(6 * n);
    this.origin = new Float64Array(3 * n);
    this.handle = reg.i32(n);
    this.gen = reg.i32(n, 1);
    this.slices = reg.u8(n);
  }

  get high(): number { return this.meta[0]; }
  get count(): number { return this.meta[2]; }

  alloc(): number {
    let i = this.meta[1];
    if (i >= 0) this.meta[1] = this.nextFree[i];
    else {
      i = this.meta[0];
      if (i >= this.capacity) fail(`physics: body capacity ${this.capacity} reached; raise maxBodies`);
      this.meta[0] = i + 1;
    }
    this.live[i] = 1;
    this.meta[2]++;
    this.handle[i] = (this.gen[i] << this.slotBits) | i;
    return i;
  }

  free(i: number): void {
    this.live[i] = 0;
    this.flags[i] = 0;
    this.nextFree[i] = this.meta[1];
    this.meta[1] = i;
    this.meta[2]--;
    this.handle[i] = 0;
    const g = nextGeneration(this.gen[i], this.genLimit);
    if (g === 1) this.meta[3]++;
    this.gen[i] = g;
  }
}

export const CF_SENSOR = 1;
export const CF_EV_BEGIN = 2;
export const CF_EV_PERSIST = 4;
export const CF_EV_END = 8;

export const COMBINE_AVERAGE = 0, COMBINE_MIN = 1, COMBINE_MAX = 2, COMBINE_MULTIPLY = 3, COMBINE_GEOMETRIC = 4;

export class ColliderStore {
  readonly capacity: number;
  readonly live: Uint8Array;
  readonly body: Int32Array;
  readonly shape: Int32Array;
  /** Indexed by shape[c] of a live collider. The registry owns immutable shape data outside the byte layout. */
  readonly shapes: Shape[] = [];
  private readonly shapeIds = new Map<Shape, number>();
  private nextShape = 0;
  /** Positive for live users, zero for a free slot, −1 for a shape named in a snapshot. */
  private readonly shapeUses: number[] = [];
  readonly next: Int32Array;
  readonly localPos: Float64Array;
  readonly localRot: Float64Array;
  /** Shape origin relative to the body's centre of mass, body frame. */
  readonly comOffset: Float64Array;
  readonly worldPos: Float64Array;
  readonly worldRot: Float64Array;
  readonly worldMat: Float64Array;
  readonly aabb: Float64Array;
  readonly friction: Float64Array;
  readonly restitution: Float64Array;
  readonly rolling: Float64Array;
  readonly spinning: Float64Array;
  readonly density: Float64Array;
  readonly frictionRule: Uint8Array;
  readonly restitutionRule: Uint8Array;
  readonly category: Uint32Array;
  readonly mask: Uint32Array;
  readonly group: Int32Array;
  readonly flags: Uint8Array;
  readonly proxy: Int32Array;
  /** 0 = static tree, 1 = moving tree. */
  readonly tree: Uint8Array;
  /** Set while the collider waits in the move buffer. */
  readonly moved: Uint8Array;
  readonly userData: Float64Array;
  /** [high, freeHead, count, generation wraps] */
  readonly meta: Int32Array;
  /** The live handle of each slot (src/core/handle.ts), 0 while the slot is free. */
  readonly handle: Int32Array;
  /** Generation of the slot's current handle, or of its next one while the slot is free (1 … genLimit). */
  readonly gen: Int32Array;
  readonly slotBits: number;
  readonly genLimit: number;

  constructor(reg: StateRegistry, n: number, split: HandleSplit) {
    this.capacity = n;
    this.slotBits = split.slotBits;
    this.genLimit = split.genLimit;
    this.live = reg.u8(n);
    this.body = reg.i32(n, -1);
    this.shape = reg.i32(n, -1);
    this.next = reg.i32(n, -1);
    this.localPos = reg.f64(3 * n);
    this.localRot = reg.f64(4 * n);
    this.comOffset = reg.f64(3 * n);
    this.worldPos = reg.f64(3 * n);
    this.worldRot = reg.f64(4 * n);
    this.worldMat = reg.f64(9 * n);
    this.aabb = reg.f64(6 * n);
    this.friction = reg.f64(n);
    this.restitution = reg.f64(n);
    this.rolling = reg.f64(n);
    this.spinning = reg.f64(n);
    this.density = reg.f64(n);
    this.frictionRule = reg.u8(n);
    this.restitutionRule = reg.u8(n);
    this.category = reg.u32(n);
    this.mask = reg.u32(n);
    this.group = reg.i32(n);
    this.flags = reg.u8(n);
    this.proxy = reg.i32(n, -1);
    this.tree = reg.u8(n);
    this.moved = reg.u8(n);
    this.userData = reg.f64(n);
    this.meta = reg.i32(4);
    this.meta[1] = -1;
    this.handle = reg.i32(n);
    this.gen = reg.i32(n, 1);
  }

  get high(): number { return this.meta[0]; }
  get count(): number { return this.meta[2]; }

  private retainShape(shape: Shape): number {
    let id = this.shapeIds.get(shape);
    if (id === undefined) {
      // Always choose the first hole, independent of how a discarded branch freed its slots.
      id = this.nextShape;
      while (this.shapeUses[id]) id++;
      this.nextShape = id + 1;
      this.shapes[id] = shape;
      this.shapeIds.set(shape, id);
      this.shapeUses[id] = 1;
    } else if (this.shapeUses[id] > 0) this.shapeUses[id]++;
    return id;
  }

  private dropShape(id: number): void {
    this.shapeIds.delete(this.shapes[id]);
    delete this.shapes[id];
    this.shapeUses[id] = 0;
    while (this.shapeUses.length && this.shapeUses[this.shapeUses.length - 1] === 0) this.shapeUses.pop();
    this.shapes.length = this.shapeUses.length;
    this.nextShape = Math.min(this.nextShape, id);
  }

  /** A snapshot holds shape indices only. Even a copy of the bytes can restore them later, so slots
   * actually captured must stay stable. Shapes created and retired between snapshots remain recyclable. */
  keepShapes(): void {
    for (let c = 0; c < this.high; c++) if (this.live[c]) this.shapeUses[this.shape[c]] = -1;
  }

  /** Once the collider arrays have been restored, uncaptured shapes from the discarded branch have no users. */
  restoreShapes(): void {
    this.keepShapes();
    for (let i = this.shapeUses.length - 1; i >= 0; i--) if (this.shapeUses[i] > 0) this.dropShape(i);
  }

  alloc(shape: Shape): number {
    let i = this.meta[1];
    if (i >= 0) this.meta[1] = this.next[i];
    else {
      i = this.meta[0];
      if (i >= this.capacity) fail(`physics: collider capacity ${this.capacity} reached; raise maxColliders`);
      this.meta[0] = i + 1;
    }
    this.shape[i] = this.retainShape(shape);
    this.live[i] = 1;
    this.next[i] = -1;
    this.meta[2]++;
    this.handle[i] = (this.gen[i] << this.slotBits) | i;
    return i;
  }

  free(i: number): void {
    const id = this.shape[i];
    if (this.shapeUses[id] > 0 && --this.shapeUses[id] === 0) this.dropShape(id);
    this.shape[i] = -1;
    this.live[i] = 0;
    this.body[i] = -1;
    this.proxy[i] = -1;
    this.moved[i] = 0;
    this.next[i] = this.meta[1];
    this.meta[1] = i;
    this.meta[2]--;
    this.handle[i] = 0;
    const g = nextGeneration(this.gen[i], this.genLimit);
    if (g === 1) this.meta[3]++;
    this.gen[i] = g;
  }
}

export const KF_TOUCHING = 1;
export const KF_SENSOR = 2;
/** Started touching during this step; the begin event waits for the solver's impulse. */
export const KF_BEGAN = 4;
export const KF_DISABLED = 8;
/** Narrow phase found the surfaces within touchSlop this step. */
export const KF_GEOM = 16;
/** Whether the pair may still collide is to be asked again (World._refilter). */
export const KF_REFILTER = 32;

// Manifold layout (stride MS): normal, count, friction impulse (world),
// twist impulse, rolling impulse (world), then points of stride PS.
export const M_NX = 0, M_COUNT = 3, M_FX = 4, M_TWIST = 7, M_RX = 8, M_POINTS = 12;
export const P_X = 0, P_SEP = 3, P_ID = 4, P_IMPULSE = 5, P_TOTAL = 6, P_SPEED = 7;
export const PS = 8;
export const MS = M_POINTS + 4 * PS;

export class ContactStore {
  capacity: number;
  live: Uint8Array;
  colliderA: Int32Array;
  colliderB: Int32Array;
  bodyA: Int32Array;
  bodyB: Int32Array;
  flags: Uint8Array;
  /** friction, restitution, rolling, spinning */
  material: Float64Array;
  /** Narrow-phase cache: last axis (3) and feature choice. */
  cache: Float64Array;
  /** First manifold, or −1. */
  manifold: Int32Array;
  /** Body contact lists: edge 2k belongs to bodyA, 2k+1 to bodyB. */
  edgeNext: Int32Array;
  edgePrev: Int32Array;
  nextFree: Int32Array;
  /** Normal impulse summed over the collision substeps of the current step, and this step's begin event (−1 if none). */
  stepImpulse: Float64Array;
  beginEvent: Int32Array;
  /** [high, freeHead, count, contact capacity, manifold capacity] */
  readonly meta: Int32Array;

  manifoldCapacity: number;
  mdata: Float64Array;
  mnext: Int32Array;
  mowner: Int32Array;
  /** [freeHead, count, high] */
  readonly mmeta: Int32Array;
  private readonly reg: StateRegistry;

  private readonly snapshotOffset: number;

  constructor(reg: StateRegistry, n: number, manifolds: number) {
    this.snapshotOffset = reg.byteLength;
    this.reg = reg;
    this.capacity = n;
    this.live = reg.u8(n);
    this.colliderA = reg.i32(n, -1);
    this.colliderB = reg.i32(n, -1);
    this.bodyA = reg.i32(n, -1);
    this.bodyB = reg.i32(n, -1);
    this.flags = reg.u8(n);
    this.material = reg.f64(4 * n);
    this.cache = reg.f64(4 * n);
    this.manifold = reg.i32(n, -1);
    this.edgeNext = reg.i32(2 * n, -1);
    this.edgePrev = reg.i32(2 * n, -1);
    this.nextFree = reg.i32(n, -1);
    this.stepImpulse = reg.f64(n);
    this.beginEvent = reg.i32(n, -1);
    this.meta = reg.i32(5);
    this.meta[1] = -1;
    this.meta[3] = n;
    this.meta[4] = manifolds;
    this.manifoldCapacity = manifolds;
    this.mdata = reg.f64(manifolds * MS);
    this.mnext = reg.i32(manifolds, -1);
    this.mowner = reg.i32(manifolds, -1);
    this.mmeta = reg.i32(3);
    this.mmeta[0] = -1;
  }

  /** Grows (or, when restoring a snapshot, sets) the contact capacity. */
  resizeContacts(n: number): void {
    const r = this.reg;
    this.live = r.resize(this.live, n);
    this.colliderA = r.resize(this.colliderA, n, -1);
    this.colliderB = r.resize(this.colliderB, n, -1);
    this.bodyA = r.resize(this.bodyA, n, -1);
    this.bodyB = r.resize(this.bodyB, n, -1);
    this.flags = r.resize(this.flags, n);
    this.material = r.resize(this.material, 4 * n);
    this.cache = r.resize(this.cache, 4 * n);
    this.manifold = r.resize(this.manifold, n, -1);
    this.edgeNext = r.resize(this.edgeNext, 2 * n, -1);
    this.edgePrev = r.resize(this.edgePrev, 2 * n, -1);
    this.nextFree = r.resize(this.nextFree, n, -1);
    this.stepImpulse = r.resize(this.stepImpulse, n);
    this.beginEvent = r.resize(this.beginEvent, n, -1);
    this.capacity = n;
    this.meta[3] = n;
  }

  /** Grows (or, when restoring a snapshot, sets) the manifold pool. */
  resizeManifolds(n: number): void {
    const r = this.reg;
    this.mdata = r.resize(this.mdata, n * MS);
    this.mnext = r.resize(this.mnext, n, -1);
    this.mowner = r.resize(this.mowner, n, -1);
    this.manifoldCapacity = n;
    this.meta[4] = n;
  }

  /**
   * Bytes of the arrays above at `n` contacts and `m` manifolds, as they would be after resizeContacts(n) and
   * resizeManifolds(m): restore checks a snapshot's length with it before it resizes anything.
   */
  bytesAt(n: number, m: number): number {
    return this.contactBytes(n) + sized(this.mdata, this.manifoldCapacity, m) +
      sized(this.mnext, this.manifoldCapacity, m) + sized(this.mowner, this.manifoldCapacity, m);
  }

  /** Byte offset of the contact metadata in the base state at the proposed capacity. */
  metaOffset(n: number): number { return this.snapshotOffset + this.contactBytes(n); }

  private contactBytes(n: number): number {
    const c = this.capacity;
    return sized(this.live, c, n) + sized(this.colliderA, c, n) + sized(this.colliderB, c, n) + sized(this.bodyA, c, n) +
      sized(this.bodyB, c, n) + sized(this.flags, c, n) + sized(this.material, c, n) + sized(this.cache, c, n) +
      sized(this.manifold, c, n) + sized(this.edgeNext, c, n) + sized(this.edgePrev, c, n) + sized(this.nextFree, c, n) +
      sized(this.stepImpulse, c, n) + sized(this.beginEvent, c, n);
  }

  get high(): number { return this.meta[0]; }
  get count(): number { return this.meta[2]; }

  /** Returns −1 when full (the pair is skipped and counted). */
  alloc(): number {
    let i = this.meta[1];
    if (i >= 0) this.meta[1] = this.nextFree[i];
    else {
      i = this.meta[0];
      if (i >= this.capacity) return -1;
      this.meta[0] = i + 1;
    }
    // A previous pair can disappear before the final collision substep.
    this.beginEvent[i] = -1;
    this.stepImpulse[i] = 0;
    this.live[i] = 1;
    this.meta[2]++;
    return i;
  }

  free(i: number): void {
    this.live[i] = 0;
    this.flags[i] = 0;
    this.nextFree[i] = this.meta[1];
    this.meta[1] = i;
    this.meta[2]--;
  }

  /** New zeroed manifold, or −1 when the pool is exhausted. */
  allocManifold(owner: number): number {
    let m = this.mmeta[0];
    if (m >= 0) this.mmeta[0] = this.mnext[m];
    else {
      m = this.mmeta[2];
      if (m >= this.manifoldCapacity) return -1;
      this.mmeta[2] = m + 1;
    }
    this.mmeta[1]++;
    this.mnext[m] = -1;
    this.mowner[m] = owner;
    this.mdata.fill(0, m * MS, m * MS + MS);
    return m;
  }

  freeManifold(m: number): void {
    this.mowner[m] = -1;
    this.mnext[m] = this.mmeta[0];
    this.mmeta[0] = m;
    this.mmeta[1]--;
  }
}

/** Registered bytes of an array of `cap` entries' worth after it is resized to `n` entries' worth. */
function sized(a: StateArray, cap: number, n: number): number {
  return Math.ceil(a.BYTES_PER_ELEMENT * (a.length / cap) * n / 8) * 8;
}
