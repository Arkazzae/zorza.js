import { fail } from '../core/assert.ts';
import { PI, TWO_PI, sinCosInto, wrapAngle } from '../core/math/deterministic-angle.ts';
import { Cast2D, CONTACT_SLOP, castCollider2D, containsPoint2D } from './collision.ts';
import { CONTACT_BEGIN_2D, Contacts2D, Events2D, filtersMatch, SENSOR_EXIT_2D } from './contacts.ts';
import type { Shape2D } from './shapes.ts';
import { State2D } from './snapshot.ts';
import { B, BODY_STRIDE, C, COLLIDER_STRIDE, DYNAMIC, KINEMATIC, STATIC, Store2D, VERTICES_STRIDE } from './store.ts';

/** What `new World2D()` takes. Every capacity is fixed for the world's life; a full store throws when one more is made. */
export interface WorldOptions2D {
  /** Gravity, m/s², +Y up; each finite. @default [0, -9.81] */
  gravity?: readonly [x: number, y: number];
  /** Length of one fixed tick, s, from 0.00001 to 1. @default 1 / 60 */
  timestep?: number;
  /** Ticks one step(dt) runs at most, 1 to 128; time beyond them is dropped and counted in stats.droppedTime. @default 8 */
  maxStepsPerCall?: number;
  /** Constraint sweeps per tick, 1 to 128. @default 32 */
  iterations?: number;
  /** Live bodies at most, 1 to 65,535. @default 256 */
  maxBodies?: number;
  /** Live colliders at most, 1 to 131,070. @default 2 × maxBodies */
  maxColliders?: number;
  /** Touching collider pairs per tick, 1 to 524,280; pairs past it are dropped and counted in stats.droppedContacts. @default 4 × maxColliders */
  maxContacts?: number;
  /** Events one step keeps, 0 to 524,280; more are counted in events.dropped. @default 2 × maxContacts, at most 524,280 */
  maxEvents?: number;
  /** Seconds an island stays below sleepSpeed before it sleeps, 0 or more; 0 turns sleep off. @default 0.6 */
  sleepDelay?: number;
  /** Speed below which a body counts as resting, m/s (angular: rad/s, twice this), 0 or more. @default 0.035 */
  sleepSpeed?: number;
}

/**
 * What a 2D body is made with. Lengths in metres, angles in radians, +Y up. With `shape`, the body gets its first
 * collider at its origin, made from the material fields here; body.addCollider() adds more.
 */
export interface BodyDef2D extends Filter2D {
  /** How the body moves: by forces and contacts, along its velocity only, or not at all. @default 'dynamic' */
  type?: 'static' | 'kinematic' | 'dynamic';
  /** Origin x, m. @default 0 */
  x?: number;
  /** Origin y, m. @default 0 */
  y?: number;
  /** Angle about the origin, rad, counterclockwise. @default 0 */
  rotation?: number;
  /** Linear velocity of the centre of mass, m/s; ignored for a static body. @default [0, 0] */
  velocity?: readonly [x: number, y: number];
  /** rad/s, counterclockwise; ignored for a static body and with fixedRotation. @default 0 */
  angularVelocity?: number;
  /** Velocity damping, 1/s, 0 or more. @default 0 */
  linearDamping?: number;
  /** Angular velocity damping, 1/s, 0 or more. @default 0 */
  angularDamping?: number;
  /** Multiplies the world's gravity for this body; 0 floats, negative rises. @default 1 */
  gravityScale?: number;
  /** Keeps the angle: no rotation from contacts or torques. @default false */
  fixedRotation?: boolean;
  /** Sweeps one centred solid circle against static colliders, so a fast body does not pass through. Dynamic only. @default false */
  ccd?: boolean;
  /** The first collider's shape, centred on the origin. */
  shape?: Shape2D;
  /** Surface density of the first collider, kg/m², 0 or more; sensors add no mass. @default 1 */
  density?: number;
  /** Friction of the first collider, 0 or more; a pair uses the square root of the product. @default 0.5 */
  friction?: number;
  /** Restitution of the first collider, 0 to 1; a pair uses the larger. @default 0 */
  restitution?: number;
  /** The first collider detects (enter and exit) without pushing. @default false */
  sensor?: boolean;
}

export interface Filter2D {
  /** Bits this collider is in, an unsigned 32-bit mask. @default 1 */
  category?: number;
  /** Bits of the categories it meets, an unsigned 32-bit mask. @default 0xffffffff */
  mask?: number;
}

/** A collider added with body.addCollider(): its shape, its place on the body and its material. */
export interface ColliderDef2D extends Filter2D {
  shape: Shape2D;
  /** Offset from the body origin in the body frame, m. @default 0 */
  x?: number;
  /** Offset from the body origin in the body frame, m. @default 0 */
  y?: number;
  /** Angle in the body frame, rad. @default 0 */
  rotation?: number;
  /** Surface density, kg/m², 0 or more; sensors add no mass. @default 1 */
  density?: number;
  /** 0 or more; a pair uses the square root of the product. @default 0.5 */
  friction?: number;
  /** 0 to 1; a pair uses the larger. @default 0 */
  restitution?: number;
  /** Detects (enter and exit) without pushing. @default false */
  sensor?: boolean;
}

/** Which colliders a query meets: those whose category meets `mask` and whose mask meets `category`. */
export interface QueryFilter2D extends Filter2D {
  /** Whether sensors are met too. @default true */
  includeSensors?: boolean;
}

export interface PointQueryOptions2D {
  /** World point [x, y], m. */
  point: ArrayLike<number>;
  filter?: QueryFilter2D;
  /** Filled with the bodies and returned; a new array when omitted. */
  out?: Body2D[];
}

export interface AabbQueryOptions2D {
  /** World box corners [x, y], m. */
  min: ArrayLike<number>;
  max: ArrayLike<number>;
  filter?: QueryFilter2D;
  /** Filled with the bodies and returned; a new array when omitted. */
  out?: Body2D[];
}

export interface RayCastOptions2D {
  /** Start of the segment [x, y], m. */
  from: ArrayLike<number>;
  /** End of the segment [x, y], m. */
  to: ArrayLike<number>;
  filter?: QueryFilter2D;
  /** Filled and returned on a hit; a new RayHit2D when omitted. */
  out?: RayHit2D;
}

/** The nearest hit of a segment. A segment that starts inside a collider hits it at fraction 0 with a zero normal. */
export class RayHit2D {
  /** The collider's id; 0 after a miss. */
  collider = 0;
  /** The body hit, or null. */
  body: Body2D | null = null;
  /** Where along the segment, 0 at its start to 1 at its end. */
  fraction = 1;
  /** World point of the hit, m; the segment's end after a miss. */
  x = 0;
  y = 0;
  /** Unit surface normal at the hit, pointing out of the collider. */
  normalX = 0;
  normalY = 0;
}

/** Counts of the last step(dt) or stepFixed(). */
export interface WorldStats2D {
  /** Ticks the call ran. */
  readonly steps: number;
  /** Time the call dropped past maxStepsPerCall ticks, s. */
  readonly droppedTime: number;
  /** Primary-axis overlaps checked by the broad phase in the last fixed tick. */
  readonly broadPhaseChecks: number;
  /** Pairs whose boxes overlap in the last tick. */
  readonly candidatePairs: number;
  /** Touching pairs kept in the last tick. */
  readonly contacts: number;
  /** Touching pairs dropped past maxContacts in the call. */
  readonly droppedContacts: number;
  /** Deepest overlap among the contacts the last tick found, m. */
  readonly maxPenetration: number;
  /** Continuous-collision impacts in the call. */
  readonly ccdHits: number;
}

const UINT_MAX = 0xffffffff;
const TICK = 0, ACCUMULATOR = 1, CONTACT_COUNT = 2;
const CCD_IMPACTS = 4;
const STATE_CLOCK = 0, STATE_BODY_HANDLES = 1, STATE_BODY_GENERATIONS = 2, STATE_BODIES = 3;
const STATE_COLLIDER_HANDLES = 4, STATE_COLLIDER_GENERATIONS = 5, STATE_COLLIDERS = 6, STATE_MANIFOLDS = 9;

function finite(value: number, label: string): number {
  if (!Number.isFinite(value)) fail('2D physics: expected finite ' + label);
  return value;
}

function nonnegative(value: number, label: string): number {
  if (!(value >= 0) || !Number.isFinite(value)) fail('2D physics: expected nonnegative ' + label);
  return value;
}

function uint(value: number): number {
  if ((value >>> 0) !== value) fail('2D physics: filters use unsigned 32-bit masks');
  return value;
}

function boundedInt(value: number, minimum: number, maximum: number): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) fail('2D physics: invalid integer option');
  return value;
}

function queryAllows(c: Float64Array, offset: number, category: number, mask: number, sensors: boolean): boolean {
  return (sensors || !c[offset + C.sensor]) && (mask & c[offset + C.category]) !== 0 && (category & c[offset + C.mask]) !== 0;
}

/**
 * A 2D rigid-body world in metres, seconds and radians, +Y up, angles counterclockwise. Its stores have fixed capacities
 * (WorldOptions2D), and a step allocates nothing.
 */
export class World2D {
  /** Length of one fixed tick, s. */
  readonly timestep: number;
  /** The contact and sensor events of the last step(dt) or stepFixed(), in parallel arrays. */
  readonly events: Events2D;
  readonly #store: Store2D;
  readonly #contacts: Contacts2D;
  readonly #gx: number;
  readonly #gy: number;
  readonly #maxSteps: number;
  readonly #iterations: number;
  readonly #sleepDelay: number;
  readonly #sleepSpeed: number;
  readonly #clock = new Float64Array(3);
  readonly #state: State2D;
  readonly #movedBodies: Uint8Array;
  readonly #hit = new Cast2D();
  readonly #stats = { steps: 0, droppedTime: 0, broadPhaseChecks: 0, candidatePairs: 0, contacts: 0, droppedContacts: 0, maxPenetration: 0, ccdHits: 0 };

  constructor(options: WorldOptions2D = {}) {
    const h = finite(options.timestep ?? 1 / 60, 'timestep');
    if (h < 0.00001 || h > 1) fail('2D physics: timestep must be between 0.00001 and 1 second');
    this.timestep = h;
    this.#gx = finite(options.gravity?.[0] ?? 0, 'gravity x');
    this.#gy = finite(options.gravity?.[1] ?? -9.81, 'gravity y');
    this.#maxSteps = boundedInt(options.maxStepsPerCall ?? 8, 1, 128);
    this.#iterations = boundedInt(options.iterations ?? 32, 1, 128);
    this.#sleepDelay = nonnegative(options.sleepDelay ?? 0.6, 'sleep delay');
    this.#sleepSpeed = nonnegative(options.sleepSpeed ?? 0.035, 'sleep speed');
    const bodies = boundedInt(options.maxBodies ?? 256, 1, 65535);
    const colliders = boundedInt(options.maxColliders ?? bodies * 2, 1, 131070);
    const contacts = boundedInt(options.maxContacts ?? colliders * 4, 1, 524280);
    const events = boundedInt(options.maxEvents ?? Math.min(524280, contacts * 2), 0, 524280);
    const store = this.#store = new Store2D(bodies, colliders);
    this.#movedBodies = new Uint8Array(bodies);
    this._objs = new Array<Body2D | null>(bodies).fill(null);
    this.#contacts = new Contacts2D(bodies, colliders, contacts, this.#gx, this.#gy);
    this.events = new Events2D(events);
    const frame = this.#contacts.frame;
    this.#state = new State2D(new Float64Array([bodies, colliders, contacts, events, h, this.#gx, this.#gy, this.#maxSteps,
      this.#iterations, this.#sleepDelay, this.#sleepSpeed]), [
      this.#clock, store.bodySlots.handles, store.bodySlots.generations, store.bodies,
      store.colliderSlots.handles, store.colliderSlots.generations, store.colliders, store.localVertices,
      frame.pairs, frame.manifolds, frame.points,
    ]);
  }

  /** Fixed ticks run since the world was made (or since the state a snapshot restored). */
  get stepCount(): number { return this.#clock[TICK]; }
  /** Counts of the last step; the same object every call, so read it, do not keep it. */
  get stats(): WorldStats2D { return this.#stats; }
  /** Bytes of a snapshot of this world, fixed by its options. */
  get snapshotBytes(): number { return this.#state.byteLength; }

  /**
   * Creates a body and returns its object; with `shape`, also its first collider. See restore() for what a snapshot
   * does to the object.
   */
  createBody(def: BodyDef2D = {}): Body2D {
    const type = def.type ?? 'dynamic';
    if (type !== 'dynamic' && type !== 'static' && type !== 'kinematic') fail('2D physics: unknown body type');
    if (def.ccd && type !== 'dynamic') fail('2D physics: CCD requires a dynamic body');
    // development only {
    const old = def as { position?: unknown; angle?: unknown; linearVelocity?: unknown };
    if (old.position !== undefined || old.angle !== undefined || old.linearVelocity !== undefined) {
      fail('2D physics: createBody takes x, y, rotation and velocity, not position, angle or linearVelocity');
    }
    // } development only
    const x = finite(def.x ?? 0, 'body x'), y = finite(def.y ?? 0, 'body y');
    const angle = wrapAngle(finite(def.rotation ?? 0, 'body rotation') % TWO_PI);
    const vx = finite(def.velocity?.[0] ?? 0, 'body velocity x'), vy = finite(def.velocity?.[1] ?? 0, 'body velocity y');
    const omega = finite(def.angularVelocity ?? 0, 'body angular velocity');
    const g = finite(def.gravityScale ?? 1, 'gravity scale');
    const damping = nonnegative(def.linearDamping ?? 0, 'linear damping'), angular = nonnegative(def.angularDamping ?? 0, 'angular damping');
    const store = this.#store, slots = store.bodySlots, slot = slots.nextSlot(), o = slot * BODY_STRIDE, b = store.bodies;
    const generation = slots.generations[slot];
    slots.acquire(slot);
    b.fill(0, o, o + BODY_STRIDE);
    b[o + B.x] = x; b[o + B.y] = y; b[o + B.angle] = angle;
    b[o + B.type] = type === 'dynamic' ? DYNAMIC : type === 'kinematic' ? KINEMATIC : STATIC;
    b[o + B.vx] = type === 'static' ? 0 : vx; b[o + B.vy] = type === 'static' ? 0 : vy;
    b[o + B.omega] = type === 'static' || def.fixedRotation ? 0 : omega;
    b[o + B.invMass] = type === 'dynamic' ? 1 : 0;
    b[o + B.invInertia] = type === 'dynamic' && !def.fixedRotation ? 1 : 0;
    b[o + B.lock] = Number(!!def.fixedRotation); b[o + B.ccd] = Number(!!def.ccd);
    b[o + B.gravityScale] = g; b[o + B.damping] = damping; b[o + B.angularDamping] = angular;
    store.rotateBody(o);
    try {
      const shape = def.shape;
      if (shape !== undefined) this.#collider(slot, shape, 0, 0, 0, def);
    } catch (error) {
      // A rejected initial collider must not consume a body slot or generation.
      slots.handles[slot] = 0;
      slots.generations[slot] = generation;
      b.fill(0, o, o + BODY_STRIDE);
      throw error;
    }
    return this._objs[slot] = new Body2D(this, slots.handles[slot], slot);
  }

  /** The object of a live body handle (from events or queries), or null. */
  body(handle: number): Body2D | null {
    const s = this.#store.bodySlots.slot(handle);
    return s < 0 ? null : this._objs[s];
  }

  /** @internal Body object of each slot: the current owner, kept after the body dies until the slot is reused. */
  readonly _objs: (Body2D | null)[];
  /** The object of every slot when each snapshot was taken, by the snapshot's buffer (see the 3D world). */
  readonly #snapObjs = new WeakMap<Uint8Array, (Body2D | null)[]>();
  #listened = false;
  /** While listeners run, event delivery and frame time accounting are still in progress. */
  #inListener = false;
  #dispatched = 0;


  /** @internal */
  _listen(): void { this.#listened = true; }
  /** @internal The store, for debugDraw2D. */
  get _store(): Store2D { return this.#store; }
  /** @internal The body store and the live handle of each slot, for the objects. */
  get _bodies(): Float64Array { return this.#store.bodies; }
  /** @internal */
  get _handles(): Uint32Array { return this.#store.bodySlots.handles; }
  /** @internal Seconds a body must be still before it sleeps; 0 when sleep is off. */
  get _sleepDelay(): number { return this.#sleepDelay; }

  /** Hands the contact and sensor events of the last fixed step to the bodies' listeners, both sides of each. */
  #dispatch(): void {
    const E = this.events, n = E.count, objs = this._objs, slots = this.#store.bodySlots, H = slots.handles;
    for (let i = this.#dispatched; i < n; i++) {
      const t = E.type[i];
      if (t < CONTACT_BEGIN_2D || t > SENSOR_EXIT_2D) continue;
      const k = t - CONTACT_BEGIN_2D, ha = E.bodyA[i], hb = E.bodyB[i];
      const sa = slots.slot(ha), sb = slots.slot(hb);
      // The object that owns each body now; none when the body died since the event was raised.
      const oa = sa >= 0 ? objs[sa] : null, ob = sb >= 0 ? objs[sb] : null;
      if (oa !== null && oa._on !== null && oa._on[k] !== null) this.#emit(oa, ob, i, 1, k);
      // A listener of A may have removed B, or A itself: B hears only while it lives, and an A gone since is null.
      if (ob !== null && ob._on !== null && ob._on[k] !== null && H[sb] === hb) this.#emit(ob, sa >= 0 && H[sa] === ha ? oa : null, i, -1, k);
    }
    this.#dispatched = n;
  }

  readonly #contactHit = new ContactHitRecord2D();
  #emit(self: Body2D, other: Body2D | null, i: number, sign: number, k: number): void {
    const h = this.#contactHit, E = this.events;
    h.other = other;
    h.speed = E.speed[i];
    // Point and normal of a contact that began: the manifold of this step, found by its colliders.
    const f = this.#contacts.frame, m = k === 0 ? f.find(E.colliderA[i], E.colliderB[i]) : -1;
    if (m >= 0) f.writeHit(m, sign, h.normal, h.point);
    else { h.normal.x = 0; h.normal.y = 0; h.point.x = 0; h.point.y = 0; }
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

  /** @internal Adds a collider to the live body in `body` (a slot) and returns its id. */
  _addCollider(body: number, def: ColliderDef2D): number {
    // development only {
    const old = def as { position?: unknown; angle?: unknown };
    if (old.position !== undefined || old.angle !== undefined) fail('2D physics: a collider takes x, y and rotation, not position or angle');
    // } development only
    return this.#collider(body, def.shape, def.x ?? 0, def.y ?? 0, def.rotation ?? 0, def);
  }

  #collider(owner: number, shape: Shape2D, x0: number, y0: number, a0: number, def: ColliderDef2D | BodyDef2D): number {
    const store = this.#store, c = store.colliders;
    const x = finite(x0, 'collider x'), y = finite(y0, 'collider y');
    const angle = wrapAngle(finite(a0, 'collider rotation') % TWO_PI), density = nonnegative(def.density ?? 1, 'density');
    const friction = nonnegative(def.friction ?? 0.5, 'friction'), bounce = nonnegative(def.restitution ?? 0, 'restitution');
    const category = uint(def.category ?? 1), mask = uint(def.mask ?? UINT_MAX);
    const isCircle = shape?.kind === 'circle', polygon = shape?.kind === 'polygon';
    if ((!isCircle && !polygon) || !(shape.area > 0) || !(shape.inertia > 0) ||
      !Number.isFinite(shape.area + shape.inertia + shape.centerX + shape.centerY) ||
      (isCircle && (!(shape.radius > 0) || !Number.isFinite(shape.radius))) ||
      (polygon && (shape.vertices.length < 6 || shape.vertices.length > VERTICES_STRIDE ||
        (shape.vertices.length & 1) !== 0 || !shape.vertices.every(Number.isFinite)))) fail('2D physics: invalid shape');
    if (!Number.isFinite(density * shape.area + density * shape.inertia) || bounce > 1) fail('2D physics: invalid material');
    if (!def.sensor && store.bodies[owner * BODY_STRIDE + B.ccd]) {
      if (!isCircle || x !== 0 || y !== 0 || this.#solidCollider(owner) >= 0) fail('2D physics: CCD requires one centered solid circle');
    }
    const slot = store.colliderSlots.acquire(), o = slot * COLLIDER_STRIDE;
    c.fill(0, o, o + COLLIDER_STRIDE);
    c[o + C.body] = owner; c[o + C.x] = x; c[o + C.y] = y; c[o + C.angle] = angle;
    c[o + C.density] = density; c[o + C.friction] = friction; c[o + C.bounce] = bounce;
    c[o + C.sensor] = Number(!!def.sensor); c[o + C.category] = category; c[o + C.mask] = mask;
    c[o + C.area] = shape.area; c[o + C.inertia] = shape.inertia;
    const rotation = store.rotation;
    rotation[0] = angle; sinCosInto(rotation, 0);
    c[o + C.centerX] = x + shape.centerX * rotation[1] - shape.centerY * rotation[0];
    c[o + C.centerY] = y + shape.centerX * rotation[0] + shape.centerY * rotation[1];
    if (isCircle) c[o + C.radius] = shape.radius;
    else {
      c[o + C.count] = shape.vertices.length / 2;
      store.localVertices.set(shape.vertices, slot * VERTICES_STRIDE);
      store.prepareCollider(slot);
    }
    this.#mass(owner);
    this.#updateBodyColliders(owner);
    return store.colliderSlots.handles[slot];
  }

  #solidCollider(body: number): number {
    const store = this.#store, c = store.colliders;
    for (let i = 0; i < store.colliderSlots.capacity; i++) {
      const o = i * COLLIDER_STRIDE;
      if (store.colliderSlots.handles[i] && c[o + C.body] === body && !c[o + C.sensor]) return i;
    }
    return -1;
  }

  /** @internal Removes the live body in `body` (a slot) with its colliders. */
  _destroyBody(body: number): void {
    const store = this.#store;
    for (let i = 0; i < store.colliderSlots.capacity; i++) {
      if (store.colliderSlots.handles[i] && store.colliders[i * COLLIDER_STRIDE + C.body] === body) this.#freeCollider(i);
    }
    store.bodySlots.handles[body] = 0;
    store.bodies.fill(0, body * BODY_STRIDE, (body + 1) * BODY_STRIDE);
  }

  #freeCollider(slot: number): void {
    const store = this.#store;
    store.colliderSlots.handles[slot] = 0;
    store.colliders.fill(0, slot * COLLIDER_STRIDE, (slot + 1) * COLLIDER_STRIDE);
    store.localVertices.fill(0, slot * VERTICES_STRIDE, (slot + 1) * VERTICES_STRIDE);
  }

  /** @internal */
  _removeCollider(handle: number): void {
    const store = this.#store, slot = store.colliderSlots.require(handle);
    const owner = store.colliders[slot * COLLIDER_STRIDE + C.body];
    this.#freeCollider(slot);
    this.#mass(owner);
    this.#updateBodyColliders(owner);
  }

  /** @internal _removeCollider for the ids of `ids` that are live colliders of `body`, one update. */
  _removeColliders(body: Body2D, ids: Iterable<number>): number {
    const store = this.#store;
    // Read whole, then looked up: an iterable may change the body while it is read, and a slot it frees is taken anew.
    // One that throws leaves the body as it was, and an id given twice counts once.
    const list = Array.from(ids);
    if (!body.alive) return 0;
    const owner = body.slot, taken = new Set<number>();
    for (const id of list) if (this._colliderOwner(id) === owner) taken.add(store.colliderSlots.slot(id));
    if (taken.size === 0) return 0;
    for (const slot of taken) this.#freeCollider(slot);
    this.#mass(owner);
    this.#updateBodyColliders(owner);
    return taken.size;
  }

  /** @internal The body slot of a live collider id, or −1. */
  _colliderOwner(handle: number): number {
    const s = this.#store.colliderSlots.slot(handle);
    return s < 0 ? -1 : this.#store.colliders[s * COLLIDER_STRIDE + C.body];
  }

  /** @internal */
  _setColliderFilter(handle: number, category: number, mask: number): void {
    const c = this.#store.colliders, o = this.#store.colliderSlots.require(handle) * COLLIDER_STRIDE;
    const checkedCategory = uint(category), checkedMask = uint(mask);
    c[o + C.category] = checkedCategory; c[o + C.mask] = checkedMask;
  }

  #wake(o: number): void {
    const b = this.#store.bodies;
    b[o + B.asleep] = 0; b[o + B.sleepTime] = 0;
  }

  /** @internal After a body was moved by hand: wakes it and the bodies touching it, and moves its colliders. */
  _moved(slot: number): void {
    // Teleports start a new pose. Other bodies still interpolate across the last tick.
    if (this.#history) this.#history[slot * 4] = 0;
    const store = this.#store;
    this.#wake(slot * BODY_STRIDE);
    this.#contacts.wakeNeighbors(store, store.bodySlots.handles[slot]);
    this.#updateBodyColliders(slot);
  }

  #mass(owner: number): void {
    const store = this.#store, b = store.bodies, c = store.colliders, handles = store.colliderSlots.handles;
    const o = owner * BODY_STRIDE;
    if (b[o + B.type] !== DYNAMIC) return;
    let mass = 0, mx = 0, my = 0;
    for (let i = 0; i < handles.length; i++) {
      const p = i * COLLIDER_STRIDE;
      if (!handles[i] || c[p + C.body] !== owner || c[p + C.sensor]) continue;
      const m = c[p + C.area] * c[p + C.density];
      mass += m; mx += m * c[p + C.centerX]; my += m * c[p + C.centerY];
    }
    const x = mass > 0 ? mx / mass : 0, y = mass > 0 ? my / mass : 0;
    let inertia = 0;
    for (let i = 0; i < handles.length; i++) {
      const p = i * COLLIDER_STRIDE;
      if (!handles[i] || c[p + C.body] !== owner || c[p + C.sensor]) continue;
      const dx = c[p + C.centerX] - x, dy = c[p + C.centerY] - y;
      inertia += c[p + C.density] * (c[p + C.inertia] + c[p + C.area] * (dx * dx + dy * dy));
    }
    const dx = x - b[o + B.localX], dy = y - b[o + B.localY], c0 = b[o + B.cos], s0 = b[o + B.sin];
    const wx = dx * c0 - dy * s0, wy = dx * s0 + dy * c0;
    b[o + B.x] += wx; b[o + B.y] += wy;
    b[o + B.vx] -= b[o + B.omega] * wy; b[o + B.vy] += b[o + B.omega] * wx;
    b[o + B.localX] = x; b[o + B.localY] = y;
    b[o + B.invMass] = mass > 0 ? 1 / mass : 1;
    b[o + B.invInertia] = b[o + B.lock] ? 0 : inertia > 0 ? 1 / inertia : 1;
    this.#wake(o);
  }

  #updateBodyColliders(owner: number): void {
    const store = this.#store, handles = store.colliderSlots.handles;
    for (let i = 0; i < handles.length; i++) {
      if (handles[i] && store.colliders[i * COLLIDER_STRIDE + C.body] === owner) store.updateCollider(i);
    }
  }

  /** Writes the origin x, y (m) and angle (rad) of the body with handle `handle` into out[0..2] and returns out. Throws for a handle that is not live. */
  writePose<T extends { [index: number]: number }>(handle: number, out: T): T {
    const b = this.#store.bodies, o = this.#store.bodySlots.require(handle) * BODY_STRIDE;
    const x = b[o + B.localX], y = b[o + B.localY], cos = b[o + B.cos], sin = b[o + B.sin];
    out[0] = b[o + B.x] - cos * x + sin * y; out[1] = b[o + B.y] - sin * x - cos * y; out[2] = b[o + B.angle];
    return out;
  }

  // Render history stays outside the deterministic snapshot. Only the last tick of a step needs saving.
  #history?: Float64Array;

  /** @internal Read the interpolated origin for a 2D drawable. */
  _drawPose(handle: number, out: Float64Array): void {
    this.writePose(handle, out);
    const slots = this.#store.bodySlots;
    const history = this.#history ??= new Float64Array(slots.handles.length * 4);
    const at = slots.require(handle) * 4;
    // A listener can interrupt a step before the last tick has saved its poses.
    if (history[at] !== handle || this.#clock[ACCUMULATOR] >= this.timestep) return;
    const t = this.#clock[ACCUMULATOR] / this.timestep;
    out[0] = history[at + 1] + t * (out[0] - history[at + 1]);
    out[1] = history[at + 2] + t * (out[1] - history[at + 2]);
    out[2] = history[at + 3] + t * wrapAngle(out[2] - history[at + 3]);
  }

  #savePoses(): void {
    const history = this.#history!, slots = this.#store.bodySlots.handles, b = this.#store.bodies;
    for (let i = 0; i < slots.length; i++) {
      const o = i * BODY_STRIDE, at = i * 4;
      history[at] = slots[i];
      if (!slots[i]) continue;
      const x = b[o + B.localX], y = b[o + B.localY], c = b[o + B.cos], s = b[o + B.sin];
      history[at + 1] = b[o + B.x] - c * x + s * y;
      history[at + 2] = b[o + B.y] - s * x - c * y;
      history[at + 3] = b[o + B.angle];
    }
  }

  /**
   * Writes the poses of the first `count` bodies as consecutive x, y, angle triples, the values writePose gives each,
   * so a caller syncs many bodies without a call per body. Allocates nothing.
   */
  writePoses<T extends { [index: number]: number; readonly length: number }>(bodies: ArrayLike<number>, out: T, count = bodies.length): T {
    if (!Number.isInteger(count) || count < 0 || count > bodies.length || count * 3 > out.length) {
      fail('2D physics: pose count exceeds the bodies or the output');
    }
    const b = this.#store.bodies, slots = this.#store.bodySlots;
    for (let i = 0, k = 0; i < count; i++, k += 3) {
      const o = slots.require(bodies[i]) * BODY_STRIDE;
      const x = b[o + B.localX], y = b[o + B.localY], cos = b[o + B.cos], sin = b[o + B.sin];
      out[k] = b[o + B.x] - cos * x + sin * y; out[k + 1] = b[o + B.y] - sin * x - cos * y; out[k + 2] = b[o + B.angle];
    }
    return out;
  }

  /**
   * Writes the linear velocity x, y (m/s) and the angular velocity (rad/s) of the body with handle `handle` into
   * out[0..2] and returns out. Throws for a handle that is not live.
   */
  writeVelocity<T extends { [index: number]: number }>(handle: number, out: T): T {
    const b = this.#store.bodies, o = this.#store.bodySlots.require(handle) * BODY_STRIDE;
    out[0] = b[o + B.vx]; out[1] = b[o + B.vy]; out[2] = b[o + B.omega];
    return out;
  }

  #resetStep(): void {
    this.events.clear();
    this.#dispatched = 0;
    this.#stats.steps = 0; this.#stats.droppedTime = 0; this.#stats.droppedContacts = 0; this.#stats.ccdHits = 0;
  }

  /**
   * Advances by `dt` seconds of frame time in fixed ticks of `timestep`, at most maxStepsPerCall of them, and returns how
   * many ran (0 when less than a tick has gathered). Clears `events` first; listeners run after each tick.
   */
  step(dt: number): number {
    if (this.#inListener) notInListener('step');
    nonnegative(dt, 'frame delta');
    this.#resetStep();
    const h = this.timestep, max = h * this.#maxSteps;
    const total = this.#clock[ACCUMULATOR] + dt;
    this.#clock[ACCUMULATOR] = Math.min(max, total);
    this.#stats.droppedTime = Math.max(0, total - max);
    while (this.#clock[ACCUMULATOR] + h * 1e-12 >= h && this.#stats.steps < this.#maxSteps) {
      this.#clock[ACCUMULATOR] = Math.max(0, this.#clock[ACCUMULATOR] - h);
      if (this.#history && this.#clock[ACCUMULATOR] + h * 1e-12 < h) this.#savePoses();
      this.#tick();
      if (this.#listened) this.#dispatchGuarded();
    }
    return this.#stats.steps;
  }

  /** Runs exactly one tick, without the accumulated time. Clears `events` first. */
  stepFixed(): void {
    if (this.#inListener) notInListener('stepFixed');
    this.#resetStep();
    this.#history?.fill(0);
    this.#tick();
    if (this.#listened) this.#dispatchGuarded();
  }

  /** Runs the listeners with the flag that keeps step, stepFixed, snapshot and restore out of them, cleared even if one throws. */
  #dispatchGuarded(): void {
    this.#inListener = true;
    try { this.#dispatch(); } finally { this.#inListener = false; }
  }

  #tick(): void {
    const h = this.timestep, store = this.#store, b = store.bodies, contacts = this.#contacts;
    const sleepEnabled = this.#sleepDelay > 0;
    contacts.detect(store, this.events);
    if (sleepEnabled) contacts.wakeIslands(store);
    for (let o = 0; o < b.length; o += BODY_STRIDE) {
      if (b[o + B.type] !== DYNAMIC || b[o + B.asleep]) continue;
      const mass = b[o + B.invMass], scale = b[o + B.gravityScale], damping = 1 + h * b[o + B.damping];
      b[o + B.vx] = (b[o + B.vx] + h * (scale * this.#gx + b[o + B.fx] * mass)) / damping;
      b[o + B.vy] = (b[o + B.vy] + h * (scale * this.#gy + b[o + B.fy] * mass)) / damping;
      b[o + B.omega] = (b[o + B.omega] + h * b[o + B.torque] * b[o + B.invInertia]) / (1 + h * b[o + B.angularDamping]);
      b[o + B.fx] = 0; b[o + B.fy] = 0; b[o + B.torque] = 0;
    }
    contacts.solve(store, h, this.#iterations, sleepEnabled);
    const moved = this.#movedBodies;
    moved.fill(0);
    for (let o = 0; o < b.length; o += BODY_STRIDE) {
      if ((b[o + B.type] !== DYNAMIC && b[o + B.type] !== KINEMATIC) || b[o + B.asleep]) continue;
      const body = o / BODY_STRIDE, x = b[o + B.x], y = b[o + B.y], angle = b[o + B.angle];
      const ccd = b[o + B.ccd] ? this.#solidCollider(body) : -1;
      if (ccd >= 0) this.#moveBullet(o, ccd, h);
      else {
        b[o + B.x] += b[o + B.vx] * h; b[o + B.y] += b[o + B.vy] * h;
      }
      if (b[o + B.omega] !== 0) {
        // wrapAngle written out so a non-inlined call cannot box its input or result.
        let next = (angle + b[o + B.omega] * h) % TWO_PI;
        if (next > PI || next <= -PI) {
          next -= Math.floor((next + PI) / TWO_PI) * TWO_PI;
          if (next <= -PI) next += TWO_PI;
        }
        b[o + B.angle] = next;
        store.rotateBody(o);
      }
      if (!Object.is(b[o + B.x], x) || !Object.is(b[o + B.y], y) || !Object.is(b[o + B.angle], angle)) moved[body] = 1;
    }
    if (sleepEnabled) contacts.sleepIslands(store, h, this.#sleepDelay, this.#sleepSpeed);
    store.updateColliders(moved);
    this.#clock[TICK]++;
    this.#clock[CONTACT_COUNT] = contacts.frame.count;
    this.#stats.steps++;
    this.#stats.broadPhaseChecks = contacts.broadPhaseChecks;
    this.#stats.contacts = contacts.frame.count; this.#stats.candidatePairs = contacts.candidates;
    this.#stats.droppedContacts += contacts.dropped;
    this.#stats.maxPenetration = contacts.maxPenetration;
  }

  #moveBullet(o: number, source: number, time: number): void {
    const store = this.#store, c = store.colliders, b = store.bodies, hit = this.#hit;
    const own = source * COLLIDER_STRIDE, radius = c[own + C.radius];
    for (let remaining = time, impact = 0; impact < CCD_IMPACTS && remaining > 0; impact++) {
      const x = b[o + B.x], y = b[o + B.y], vx = b[o + B.vx], vy = b[o + B.vy], dx = vx * remaining, dy = vy * remaining;
      // Discrete contacts handle slow motion. Sweeping once motion exceeds the
      // slop also avoids stationary CCD contacts at rest.
      if (dx * dx + dy * dy < CONTACT_SLOP * CONTACT_SLOP) {
        b[o + B.x] = x + dx; b[o + B.y] = y + dy;
        return;
      }
      const minX = Math.min(x, x + dx) - radius, maxX = Math.max(x, x + dx) + radius;
      const minY = Math.min(y, y + dy) - radius, maxY = Math.max(y, y + dy) + radius;
      let fraction = 1, nx = 0, ny = 0, target = -1;
      for (let i = 0; i < store.colliderSlots.capacity; i++) {
        const p = i * COLLIDER_STRIDE;
        if (!store.colliderSlots.handles[i] || c[p + C.sensor] || b[c[p + C.body] * BODY_STRIDE + B.type] !== STATIC ||
          c[p + C.minX] > maxX || c[p + C.maxX] < minX || c[p + C.minY] > maxY || c[p + C.maxY] < minY || !filtersMatch(c, own, p)) continue;
        hit.fraction = fraction;
        if (castCollider2D(store, i, x, y, dx, dy, radius, hit) && (hit.fraction < fraction || target < 0)) {
          fraction = hit.fraction; nx = hit.nx; ny = hit.ny; target = p;
        }
      }
      b[o + B.x] = x + dx * fraction; b[o + B.y] = y + dy * fraction;
      if (target < 0) return;
      this.#stats.ccdHits++;
      const normal = vx * nx + vy * ny, tangent = -vx * ny + vy * nx;
      this.#contacts.impact(store, this.events, source, target / COLLIDER_STRIDE, nx, ny, -normal);
      const bounce = normal < -1 ? Math.max(c[own + C.bounce], c[target + C.bounce]) : 0;
      const recoil = -(1 + bounce) * normal, friction = Math.sqrt(c[own + C.friction] * c[target + C.friction]);
      const spin = b[o + B.omega], invMass = b[o + B.invMass], invInertia = b[o + B.invInertia];
      const limit = friction * recoil;
      const slip = (tangent - radius * spin) * invMass / (invMass + radius * radius * invInertia);
      const slide = Math.min(limit, Math.max(-limit, slip));
      b[o + B.vx] = vx + recoil * nx + slide * ny;
      b[o + B.vy] = vy + recoil * ny - slide * nx;
      b[o + B.omega] = spin + radius * slide * invInertia / invMass;
      b[o + B.x] += nx * CONTACT_SLOP * 0.05; b[o + B.y] += ny * CONTACT_SLOP * 0.05;
      remaining *= 1 - fraction;
    }
  }

  /**
   * The bodies with a collider containing the point, each once, into `out` (a new array when omitted). The form
   * with numbers writes collider ids into a Uint32Array, allocates nothing and returns the count.
   */
  overlapPoint(options: PointQueryOptions2D): Body2D[];
  overlapPoint(x: number, y: number, out: Uint32Array, filter?: QueryFilter2D): number;
  overlapPoint(x: number | PointQueryOptions2D, y?: number, out?: Uint32Array, filter?: QueryFilter2D): number | Body2D[] {
    if (typeof x === 'number') return this.#query(x, y!, x, y!, out!, filter, true);
    const px = x.point[0], py = x.point[1];
    this.#query(px, py, px, py, this.#overlapIds, x.filter, true);
    return this.#bodiesOf(x.out ?? []);
  }

  /**
   * The bodies with a collider whose box meets the box, each once, into `out` (a new array when omitted). The form
   * with numbers writes collider ids into a Uint32Array, allocates nothing and returns the count.
   */
  overlapAabb(options: AabbQueryOptions2D): Body2D[];
  overlapAabb(minX: number, minY: number, maxX: number, maxY: number, out: Uint32Array, filter?: QueryFilter2D): number;
  overlapAabb(minX: number | AabbQueryOptions2D, minY?: number, maxX?: number, maxY?: number, out?: Uint32Array, filter?: QueryFilter2D): number | Body2D[] {
    if (typeof minX === 'number') return this.#query(minX, minY!, maxX!, maxY!, out!, filter, false);
    const { min, max } = minX;
    this.#query(min[0], min[1], max[0], max[1], this.#overlapIds, minX.filter, false);
    return this.#bodiesOf(minX.out ?? []);
  }

  /** Collider ids of the last object-form overlap. */
  readonly #overlapIds: number[] = [];
  /** Per body slot: the overlap that last listed it, so a body with many colliders is listed once without a search. */
  #overlapSeen: Uint32Array | null = null;
  #overlapMark = 0;

  #bodiesOf(out: Body2D[]): Body2D[] {
    const store = this.#store, seen = this.#overlapSeen ??= new Uint32Array(store.bodySlots.capacity), ids = this.#overlapIds;
    if (++this.#overlapMark === 0xffffffff) { seen.fill(0); this.#overlapMark = 1; }
    const mark = this.#overlapMark;
    let n = 0;
    for (let i = 0; i < ids.length; i++) {
      const b = store.colliders[store.colliderSlots.slot(ids[i]) * COLLIDER_STRIDE + C.body];
      if (seen[b] === mark) continue;
      seen[b] = mark;
      out[n++] = this._objs[b]!;
    }
    out.length = n;
    return out;
  }

  #query(x0: number, y0: number, x1: number, y1: number, out: Uint32Array | number[], filter: QueryFilter2D | undefined, point: boolean): number {
    finite(x0, 'query minimum x'); finite(y0, 'query minimum y');
    finite(x1, 'query maximum x'); finite(y1, 'query maximum y');
    if (x0 > x1 || y0 > y1) fail('2D physics: inverted query bounds');
    const store = this.#store, c = store.colliders, category = uint(filter?.category ?? UINT_MAX), mask = uint(filter?.mask ?? UINT_MAX);
    const sensors = filter?.includeSensors ?? true;
    const limit = Array.isArray(out) ? store.colliderSlots.capacity : out.length;
    let count = 0;
    for (let i = 0; i < store.colliderSlots.capacity && count < limit; i++) {
      const o = i * COLLIDER_STRIDE, handle = store.colliderSlots.handles[i];
      if (!handle || !queryAllows(c, o, category, mask, sensors) || c[o + C.minX] > x1 || c[o + C.minY] > y1 ||
        c[o + C.maxX] < x0 || c[o + C.maxY] < y0 || (point && !containsPoint2D(store, i, x0, y0))) continue;
      out[count++] = handle;
    }
    if (Array.isArray(out)) out.length = count;
    return count;
  }

  /**
   * The nearest collider the segment from `from` to `to` meets, or null. The form with numbers fills `out` (x0, y0 to
   * x1, y1, m), returns whether it hit and allocates nothing. Ties go to the lower collider slot.
   */
  rayCast(options: RayCastOptions2D): RayHit2D | null;
  rayCast(x0: number, y0: number, x1: number, y1: number, out: RayHit2D, filter?: QueryFilter2D): boolean;
  rayCast(segment: number | RayCastOptions2D, y0?: number, x1?: number, y1?: number, out?: RayHit2D, filter?: QueryFilter2D): boolean | RayHit2D | null {
    if (typeof segment === 'number') return this.#rayCast(segment, y0!, x1!, y1!, out!, filter);
    const hit = segment.out ?? new RayHit2D();
    return this.#rayCast(segment.from[0], segment.from[1], segment.to[0], segment.to[1], hit, segment.filter) ? hit : null;
  }

  #rayCast(x0: number, y0: number, x1: number, y1: number, out: RayHit2D, filter?: QueryFilter2D): boolean {
    finite(x0, 'ray start x'); finite(y0, 'ray start y'); finite(x1, 'ray end x'); finite(y1, 'ray end y');
    const dx = x1 - x0, dy = y1 - y0, store = this.#store, hit = this.#hit, c = store.colliders;
    const category = uint(filter?.category ?? UINT_MAX), mask = uint(filter?.mask ?? UINT_MAX), sensors = filter?.includeSensors ?? true;
    const minX = Math.min(x0, x1), minY = Math.min(y0, y1), maxX = Math.max(x0, x1), maxY = Math.max(y0, y1);
    out.collider = 0; out.body = null; out.fraction = 1; out.x = x1; out.y = y1; out.normalX = 0; out.normalY = 0;
    for (let i = 0; i < store.colliderSlots.capacity; i++) {
      const o = i * COLLIDER_STRIDE, handle = store.colliderSlots.handles[i];
      if (!handle || !queryAllows(c, o, category, mask, sensors) || c[o + C.minX] > maxX || c[o + C.minY] > maxY ||
        c[o + C.maxX] < minX || c[o + C.maxY] < minY) continue;
      hit.fraction = out.fraction;
      if (containsPoint2D(store, i, x0, y0)) {
        hit.fraction = 0; hit.nx = 0; hit.ny = 0;
      } else if (!castCollider2D(store, i, x0, y0, dx, dy, 0, hit)) continue;
      if (hit.fraction === out.fraction && out.collider !== 0) continue;
      out.collider = handle; out.body = this._objs[c[o + C.body]];
      out.fraction = hit.fraction; out.x = x0 + hit.fraction * dx; out.y = y0 + hit.fraction * dy;
      out.normalX = hit.nx; out.normalY = hit.ny;
      if (hit.fraction === 0) break;
    }
    return out.collider !== 0;
  }

  /** A 32-bit digest of the whole state; two worlds that will step alike give the same number. */
  hash(): number { return this.#state.hash(); }

  /** Copies the state into `out` (snapshotBytes long, made when omitted) and returns it. */
  snapshot(out?: Uint8Array): Uint8Array {
    if (this.#inListener) notInListener('snapshot');
    const buf = this.#state.snapshot(out ?? new Uint8Array(this.snapshotBytes));
    const kept = this.#snapObjs.get(buf), objs = this._objs;
    if (kept !== undefined && kept.length === objs.length) for (let i = 0; i < objs.length; i++) kept[i] = objs[i];
    else this.#snapObjs.set(buf, objs.slice());
    return buf;
  }

  #validSnapshot(read: (block: number, index: number) => number): boolean {
    const store = this.#store, frame = this.#contacts.frame;
    const tick = read(STATE_CLOCK, TICK), accumulator = read(STATE_CLOCK, ACCUMULATOR), count = read(STATE_CLOCK, CONTACT_COUNT);
    // A listener may have thrown after any completed tick. The first tick
    // leaves at most the capped input minus that tick, using step's arithmetic.
    const maxPending = this.timestep * this.#maxSteps - this.timestep;
    if (!Number.isSafeInteger(tick) || tick < 0 || accumulator < 0 ||
      (accumulator >= this.timestep && (tick === 0 || accumulator > maxPending)) ||
      !Number.isInteger(count) || count < 0 || count > frame.capacity) return false;
    for (let i = 0; i < store.bodySlots.capacity; i++) {
      const handle = read(STATE_BODY_HANDLES, i);
      if (!store.bodySlots.matches(i, handle, read(STATE_BODY_GENERATIONS, i))) return false;
      if (handle === 0) continue;
      const o = i * BODY_STRIDE, type = read(STATE_BODIES, o + B.type), mass = read(STATE_BODIES, o + B.invMass);
      if ((type !== STATIC && type !== KINEMATIC && type !== DYNAMIC) ||
        (type === DYNAMIC ? mass <= 0 : mass !== 0) || read(STATE_BODIES, o + B.invInertia) < 0) return false;
    }
    for (let i = 0; i < store.colliderSlots.capacity; i++) {
      const handle = read(STATE_COLLIDER_HANDLES, i);
      if (!store.colliderSlots.matches(i, handle, read(STATE_COLLIDER_GENERATIONS, i))) return false;
      if (handle === 0) continue;
      const o = i * COLLIDER_STRIDE, owner = read(STATE_COLLIDERS, o + C.body), vertices = read(STATE_COLLIDERS, o + C.count);
      if (!Number.isInteger(owner) || owner < 0 || owner >= store.bodySlots.capacity || !read(STATE_BODY_HANDLES, owner) ||
        (vertices ? !Number.isInteger(vertices) || vertices < 3 || vertices > VERTICES_STRIDE / 2 : read(STATE_COLLIDERS, o + C.radius) <= 0)) return false;
    }
    for (let i = 0; i < count; i++) {
      const points = read(STATE_MANIFOLDS, i * 4 + 3);
      if (points !== 1 && points !== 2) return false;
    }
    return true;
  }

  /**
   * Puts the state of a snapshot back. The snapshot must come from a world made with the same options; another one, a
   * damaged one or one of another length throws, and the world is left as it was. To recover the original body objects,
   * pass the same Uint8Array to the same world. With a copy or another view, objects are matched by id.
   */
  restore(snapshot: Uint8Array): void {
    if (this.#inListener) notInListener('restore');
    const state = this.#contacts.frame;
    this.#state.restore(snapshot, read => this.#validSnapshot(read));
    this.#history?.fill(0);
    state.clear();
    state.count = this.#clock[CONTACT_COUNT];
    for (let i = 0; i < state.count; i++) state.insert(i);
    const store = this.#store;
    for (let slot = 0; slot < store.colliderSlots.capacity; slot++) {
      if (store.colliderSlots.handles[slot]) store.prepareCollider(slot);
    }
    store.updateColliders();
    this.#resetStep();
    // Each live body gets back the object that had its handle: a body removed after the snapshot comes back with the
    // object the game holds, and a body made after it is gone, so its object reads dead.
    const H = store.bodySlots.handles, objs = this._objs, held = this.#snapObjs.get(snapshot);
    for (let s = 0; s < H.length; s++) {
      const h = H[s];
      if (h === 0) continue;
      // The snapshot's own object first: the object of now can carry the same handle number and be another.
      const was = held?.[s] ?? null, o = objs[s];
      objs[s] = was !== null && was.id === h ? was : o !== null && o.id === h ? o : new Body2D(this, h, s);
    }
    this.#stats.contacts = state.count; this.#stats.broadPhaseChecks = 0; this.#stats.candidatePairs = 0; this.#stats.maxPenetration = 0;
  }
}

/** The body events body.on() knows: contacts of solid colliders begin and end; sensors are entered and left. */
export type BodyEvent2D = 'contact' | 'contactEnd' | 'enter' | 'exit';
const BODY_EVENTS_2D: readonly BodyEvent2D[] = ['contact', 'contactEnd', 'enter', 'exit'];

/** What a 2D body listener gets: one record for every call, so copy what you keep. */
export interface ContactHit2D {
  /** The other body's object; null when it died before the step ended. */
  readonly other: Body2D | null;
  /** Approach speed along the normal when the contact began, m/s; 0 for the other events. */
  readonly speed: number;
  /** A world point of the contact when it began, m; 0, 0 for the other events. */
  readonly point: { readonly x: number; readonly y: number };
  /** Unit normal from this body towards the other when the contact began; 0, 0 for the other events. */
  readonly normal: { readonly x: number; readonly y: number };
}

class ContactHitRecord2D implements ContactHit2D {
  other: Body2D | null = null;
  speed = 0;
  readonly point = { x: 0, y: 0 };
  readonly normal = { x: 0, y: 0 };
}

class Velocity2D {
  readonly #b: Body2D;
  constructor(b: Body2D) { this.#b = b; }
  get x(): number { return this.#b._read(B.vx); }
  get y(): number { return this.#b._read(B.vy); }
  set x(v: number) { this.#b._velocityAxis(B.vx, v); }
  set y(v: number) { this.#b._velocityAxis(B.vy, v); }
  set(x: number, y: number): void { this.#b._velocity(x, y); }
}

/** x and y of a 2D body vector; a write changes the body at once. */
export interface BodyVector2D {
  /** x, m/s, +X right. */
  x: number;
  /** y, m/s, +Y up. */
  y: number;
  /** Writes both at once. */
  set(x: number, y: number): void;
}

/**
 * A body of a 2D physics world, as `world.createBody()` returns it. It answers for its body while the body lives
 * (`alive`); after `remove()`, after the slot is reused, and for a body that restore() took away, reads give zeros and
 * writes do nothing. `id` is the handle that events, queries, colliders and writePoses use.
 */
export class Body2D {
  /** The world the body is in. */
  readonly world: World2D;
  /** The body's handle: the id events carry, and what writePose, writePoses and world.body() take. Never 0. */
  readonly id: number;
  /** @internal */
  readonly slot: number;
  /** Yours: the engine never reads it. Put the game's own object here, an enemy or a pickup, to reach it from `hit.other`. @default null */
  userData: unknown = null;
  /** @internal Listeners by BODY_EVENTS_2D index, or null. */
  _on: (((hit: ContactHit2D) => void)[] | null)[] | null = null;
  #velocity: Velocity2D | null = null;
  // The world's arrays, which keep their identity for the world's life, held here so that a read is a few loads deep.
  /** @internal */ readonly _objs: (Body2D | null)[];
  /** @internal */ readonly _H: Uint32Array;
  /** @internal */ readonly _rec: Float64Array;

  /** @internal */
  constructor(world: World2D, id: number, slot: number) {
    this.world = world; this.id = id; this.slot = slot;
    this._objs = world._objs; this._H = world._handles; this._rec = world._bodies;
  }

  /** Whether the body is still in its world: false after remove(), and for a body that restore() took away. */
  get alive(): boolean { return this._objs[this.slot] === this && this._H[this.slot] === this.id; }

  /** Origin x, m; a write teleports the body and wakes it. 0 once dead. */
  get x(): number { return this.alive ? this.#origin(0) : 0; }
  set x(v: number) { if (this.alive) this.setPose(v, this.#origin(1), this._rec[this.slot * BODY_STRIDE + B.angle]); }
  /** Origin y, m; a write teleports the body and wakes it. 0 once dead. */
  get y(): number { return this.alive ? this.#origin(1) : 0; }
  set y(v: number) { if (this.alive) this.setPose(this.#origin(0), v, this._rec[this.slot * BODY_STRIDE + B.angle]); }
  /** Angle about the origin, rad, counterclockwise, from -π to π; a write turns the body and wakes it. */
  get rotation(): number { return this._read(B.angle); }
  set rotation(a: number) { if (this.alive) this.setPose(this.#origin(0), this.#origin(1), a); }
  /** Moves the origin to x, y (m) and turns the body to `rotation` (rad) at once; wakes it and the bodies touching it. Throws for a value that is not finite. */
  setPose(x: number, y: number, rotation: number): void {
    if (!this.alive) return;
    finite(x, 'body x'); finite(y, 'body y'); finite(rotation, 'body angle');
    const b = this._rec, o = this.slot * BODY_STRIDE;
    b[o + B.angle] = wrapAngle(rotation % TWO_PI);
    this.world._store.rotateBody(o);
    const lx = b[o + B.localX], ly = b[o + B.localY];
    b[o + B.x] = x + b[o + B.cos] * lx - b[o + B.sin] * ly;
    b[o + B.y] = y + b[o + B.sin] * lx + b[o + B.cos] * ly;
    this.world._moved(this.slot);
  }
  /** Linear velocity of the centre of mass, m/s; a write wakes the body, and a static body keeps none. */
  get velocity(): BodyVector2D { return this.#velocity ??= new Velocity2D(this); }
  /** Angular velocity, rad/s, counterclockwise; 0 with fixedRotation. A write wakes the body. */
  get angularVelocity(): number { return this._read(B.omega); }
  set angularVelocity(w: number) { this._velocityAxis(B.omega, w); }
  /** kg; Infinity for static and kinematic bodies, 0 once dead. */
  get mass(): number { return this.alive ? inverse(this._rec[this.slot * BODY_STRIDE + B.invMass]) : 0; }
  /** Rotational inertia about the centre of mass, kg·m²; Infinity for a static, kinematic or fixedRotation body, 0 once dead. */
  get inertia(): number { return this.alive ? inverse(this._rec[this.slot * BODY_STRIDE + B.invInertia]) : 0; }
  /**
   * False while the body sleeps, and once it is gone. Writing true wakes it now; false lets it sleep at the next tick
   * with its island, as if it had been still for the world's sleepDelay (nothing when sleep is off, sleepDelay 0).
   */
  get awake(): boolean { return this.alive && !this._rec[this.slot * BODY_STRIDE + B.asleep]; }
  set awake(on: boolean) {
    if (!this.alive) return;
    const b = this._rec, o = this.slot * BODY_STRIDE;
    if (b[o + B.type] !== DYNAMIC) return;
    if (on) { b[o + B.asleep] = 0; b[o + B.sleepTime] = 0; } else if (!b[o + B.asleep]) b[o + B.sleepTime] = this.world._sleepDelay;
  }

  /**
   * Changes the velocity at once by an impulse x, y (N·s) at the world point px, py (m; the centre of mass when
   * omitted), and wakes the body. Only a dynamic body moves.
   */
  applyImpulse(x: number, y: number, px?: number, py?: number): void {
    const o = this.#push(x, y, 'impulse x', 'impulse y');
    if (o < 0) return;
    const b = this._rec;
    // Without a point the arm is 0; the record's position is not passed through a call, where it would be boxed.
    const rx = px == null ? 0 : finite(px, 'impulse point x') - b[o + B.x], ry = py == null ? 0 : finite(py, 'impulse point y') - b[o + B.y];
    if (b[o + B.type] !== DYNAMIC) return;
    b[o + B.vx] += x * b[o + B.invMass]; b[o + B.vy] += y * b[o + B.invMass];
    b[o + B.omega] += (rx * y - ry * x) * b[o + B.invInertia];
    b[o + B.asleep] = 0; b[o + B.sleepTime] = 0;
  }
  /** Adds a force x, y (N) at the world point px, py (m; the centre of mass when omitted) to the next tick, and wakes the body. Only a dynamic body moves. */
  applyForce(x: number, y: number, px?: number, py?: number): void {
    const o = this.#push(x, y, 'force x', 'force y');
    if (o < 0) return;
    const b = this._rec;
    // Without a point the arm is 0; the record's position is not passed through a call, where it would be boxed.
    const rx = px == null ? 0 : finite(px, 'force point x') - b[o + B.x], ry = py == null ? 0 : finite(py, 'force point y') - b[o + B.y];
    if (b[o + B.type] !== DYNAMIC) return;
    b[o + B.fx] += x; b[o + B.fy] += y; b[o + B.torque] += rx * y - ry * x;
    b[o + B.asleep] = 0; b[o + B.sleepTime] = 0;
  }

  /** Removes the body with its colliders. False when it was already gone. */
  remove(): boolean {
    if (!this.alive) return false;
    this.world._destroyBody(this.slot);
    return true;
  }

  /** Adds a collider and returns its id; throws for a removed body. */
  addCollider(def: ColliderDef2D): number {
    if (!this.alive) fail('2D physics: addCollider on a removed body');
    return this.world._addCollider(this.slot, def);
  }
  /** Removes one of this body's colliders. False when the id is not a live collider of this body. */
  removeCollider(id: number): boolean {
    if (!this.hasCollider(id)) return false;
    this.world._removeCollider(id);
    return true;
  }
  /**
   * Removes several of this body's colliders as removeCollider would one after another, but updates the mass and the
   * boxes once. Ids that are not live colliders of this body are ignored. Returns how many it removed.
   */
  removeColliders(ids: Iterable<number>): number { return this.alive ? this.world._removeColliders(this, ids) : 0; }
  /** True while `id` is a live collider of this body. */
  hasCollider(id: number): boolean { return this.alive && this.world._colliderOwner(id) === this.slot; }
  /** Sets the category and mask bits (unsigned 32-bit) of one of this body's colliders; nothing for another id. */
  setColliderFilter(id: number, category: number, mask: number): void {
    if (this.hasCollider(id)) this.world._setColliderFilter(id, category, mask);
  }

  /**
   * Calls `fn` after the fixed step that raised the event, with this body as the side that hears it: `contact` and
   * `contactEnd` when a solid contact begins and ends, `enter` and `exit` for sensors. Both bodies of a pair hear it.
   */
  on(event: BodyEvent2D, fn: (hit: ContactHit2D) => void): void {
    const k = eventIndex2D(event);
    const on = this._on ??= [null, null, null, null];
    on[k] = on[k] === null ? [fn] : [...on[k]!, fn];
    this.world._listen();
  }
  /** Removes a listener added with on(). */
  off(event: BodyEvent2D, fn: (hit: ContactHit2D) => void): void {
    const k = eventIndex2D(event), list = this._on?.[k];
    if (list == null) return;
    const rest = list.filter(f => f !== fn);
    this._on![k] = rest.length ? rest : null;
  }

  /** @internal One field of the body record; 0 when dead. */
  _read(field: number): number { return this.alive ? this._rec[this.slot * BODY_STRIDE + field] : 0; }
  /**
   * @internal Sets the linear velocity and wakes the body; a static body keeps none. The values not given stay in the
   * record rather than pass through a call, where a fraction would be boxed.
   */
  _velocity(x: number, y: number): void {
    if (!this.alive) return;
    finite(x, 'velocity x'); finite(y, 'velocity y');
    const b = this._rec, o = this.slot * BODY_STRIDE;
    if (b[o + B.type] === STATIC) return;
    b[o + B.vx] = x; b[o + B.vy] = y;
    if (b[o + B.lock]) b[o + B.omega] = 0;
    b[o + B.asleep] = 0; b[o + B.sleepTime] = 0;
  }
  /** @internal One of vx, vy and omega, as _velocity sets it. */
  _velocityAxis(field: number, v: number): void {
    if (!this.alive) return;
    finite(v, field === B.vx ? 'velocity x' : field === B.vy ? 'velocity y' : 'angular velocity');
    const b = this._rec, o = this.slot * BODY_STRIDE;
    if (b[o + B.type] === STATIC) return;
    b[o + field] = v;
    if (b[o + B.lock]) b[o + B.omega] = 0;
    b[o + B.asleep] = 0; b[o + B.sleepTime] = 0;
  }
  /** The body's record offset after the finite checks of a push, or −1 for a dead body. */
  #push(x: number, y: number, labelX: string, labelY: string): number {
    if (!this.alive) return -1;
    finite(x, labelX); finite(y, labelY);
    return this.slot * BODY_STRIDE;
  }
  #origin(axis: number): number {
    const b = this._rec, o = this.slot * BODY_STRIDE;
    const x = b[o + B.localX], y = b[o + B.localY], cos = b[o + B.cos], sin = b[o + B.sin];
    return axis === 0 ? b[o + B.x] - cos * x + sin * y : b[o + B.y] - sin * x - cos * y;
  }
}

function notInListener(what: string): never {
  return fail(`2D physics: ${what}() inside a contact listener is too early. Call it after the step returns`);
}

/** 1 / v, or Infinity for 0 (a body that no force moves). */
function inverse(v: number): number { return v > 0 ? 1 / v : Infinity; }

function eventIndex2D(event: BodyEvent2D): number {
  const k = BODY_EVENTS_2D.indexOf(event);
  if (k < 0) fail(`2D physics: body.on() knows 'contact', 'contactEnd', 'enter' and 'exit', not '${String(event)}'`);
  return k;
}
