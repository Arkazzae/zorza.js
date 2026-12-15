import { fail } from '../core/assert.ts';
import { TWO_PI, sinCosInto, wrapAngle } from '../core/math/deterministic-angle.ts';
import { Cast2D, CONTACT_SLOP, castCollider2D, containsPoint2D } from './collision.ts';
import { Contacts2D, Events2D, filtersMatch } from './contacts.ts';
import type { Shape2D } from './shapes.ts';
import { State2D } from './snapshot.ts';
import { B, BODY_STRIDE, C, COLLIDER_STRIDE, DYNAMIC, KINEMATIC, STATIC, Store2D, VERTICES_STRIDE } from './store.ts';

export interface WorldOptions2D {
  gravity?: readonly [x: number, y: number];
  timestep?: number;
  maxStepsPerCall?: number;
  /** Constraint sweeps per tick. The default is 32. */
  iterations?: number;
  maxBodies?: number;
  maxColliders?: number;
  maxContacts?: number;
  maxEvents?: number;
  /** Seconds below sleepSpeed before an island sleeps. 0 disables sleep. */
  sleepDelay?: number;
  sleepSpeed?: number;
}

export interface BodyDef2D {
  type?: 'static' | 'kinematic' | 'dynamic';
  position?: readonly [x: number, y: number];
  angle?: number;
  linearVelocity?: readonly [x: number, y: number];
  angularVelocity?: number;
  linearDamping?: number;
  angularDamping?: number;
  gravityScale?: number;
  fixedRotation?: boolean;
  /** Sweeps one centered non-sensor circle against static solids. */
  ccd?: boolean;
}

export interface Filter2D {
  category?: number;
  mask?: number;
}

export interface ColliderDef2D extends Filter2D {
  shape: Shape2D;
  /** Local to the authored body origin. */
  position?: readonly [x: number, y: number];
  angle?: number;
  /** Surface density in kg/m². Sensors do not contribute mass. */
  density?: number;
  friction?: number;
  restitution?: number;
  sensor?: boolean;
}

export interface QueryFilter2D extends Filter2D {
  includeSensors?: boolean;
}

export interface PointQueryOptions2D {
  point: ArrayLike<number>;
  filter?: QueryFilter2D;
  out?: number[];
}

export interface AabbQueryOptions2D {
  min: ArrayLike<number>;
  max: ArrayLike<number>;
  filter?: QueryFilter2D;
  out?: number[];
}

export interface RayCastOptions2D {
  from: ArrayLike<number>;
  to: ArrayLike<number>;
  filter?: QueryFilter2D;
  out?: RayHit2D;
}

export class RayHit2D {
  collider = 0;
  body = 0;
  fraction = 1;
  x = 0;
  y = 0;
  normalX = 0;
  normalY = 0;
}

export interface WorldStats2D {
  readonly steps: number;
  readonly droppedTime: number;
  /** Primary-axis overlaps checked by the broad phase in the last fixed tick. */
  readonly broadPhaseChecks: number;
  readonly candidatePairs: number;
  readonly contacts: number;
  readonly droppedContacts: number;
  readonly maxPenetration: number;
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

export class World2D {
  readonly timestep: number;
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

  get stepCount(): number { return this.#clock[TICK]; }
  get stats(): WorldStats2D { return this.#stats; }
  get snapshotBytes(): number { return this.#state.byteLength; }

  createBody(def: BodyDef2D = {}): number {
    const type = def.type ?? 'dynamic';
    if (type !== 'dynamic' && type !== 'static' && type !== 'kinematic') fail('2D physics: unknown body type');
    if (def.ccd && type !== 'dynamic') fail('2D physics: CCD requires a dynamic body');
    const x = finite(def.position?.[0] ?? 0, 'body x'), y = finite(def.position?.[1] ?? 0, 'body y');
    const angle = wrapAngle(finite(def.angle ?? 0, 'body angle') % TWO_PI);
    const vx = finite(def.linearVelocity?.[0] ?? 0, 'body velocity x'), vy = finite(def.linearVelocity?.[1] ?? 0, 'body velocity y');
    const omega = finite(def.angularVelocity ?? 0, 'body angular velocity');
    const g = finite(def.gravityScale ?? 1, 'gravity scale');
    const damping = nonnegative(def.linearDamping ?? 0, 'linear damping'), angular = nonnegative(def.angularDamping ?? 0, 'angular damping');
    const store = this.#store, slot = store.bodySlots.acquire(), o = slot * BODY_STRIDE, b = store.bodies;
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
    return store.bodySlots.handles[slot];
  }

  createCollider(body: number, def: ColliderDef2D): number {
    const store = this.#store, owner = store.bodySlots.require(body), shape = def.shape, c = store.colliders;
    const x = finite(def.position?.[0] ?? 0, 'collider x'), y = finite(def.position?.[1] ?? 0, 'collider y');
    const angle = wrapAngle(finite(def.angle ?? 0, 'collider angle') % TWO_PI), density = nonnegative(def.density ?? 1, 'density');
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

  destroyBody(handle: number): void {
    const store = this.#store, body = store.bodySlots.require(handle);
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

  destroyCollider(handle: number): void {
    const store = this.#store, slot = store.colliderSlots.require(handle);
    const owner = store.colliders[slot * COLLIDER_STRIDE + C.body];
    this.#freeCollider(slot);
    this.#mass(owner);
    this.#updateBodyColliders(owner);
  }

  isBodyValid(handle: number): boolean { return this.#store.bodySlots.slot(handle) >= 0; }
  isColliderValid(handle: number): boolean { return this.#store.colliderSlots.slot(handle) >= 0; }

  setColliderFilter(handle: number, category: number, mask: number): void {
    const c = this.#store.colliders, o = this.#store.colliderSlots.require(handle) * COLLIDER_STRIDE;
    const checkedCategory = uint(category), checkedMask = uint(mask);
    c[o + C.category] = checkedCategory; c[o + C.mask] = checkedMask;
  }

  #wake(o: number): void {
    const b = this.#store.bodies;
    b[o + B.asleep] = 0; b[o + B.sleepTime] = 0;
  }

  isSleeping(handle: number): boolean { return !!this.#store.bodies[this.#store.bodySlots.require(handle) * BODY_STRIDE + B.asleep]; }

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

  writePose<T extends { [index: number]: number }>(handle: number, out: T): T {
    const b = this.#store.bodies, o = this.#store.bodySlots.require(handle) * BODY_STRIDE;
    const x = b[o + B.localX], y = b[o + B.localY], cos = b[o + B.cos], sin = b[o + B.sin];
    out[0] = b[o + B.x] - cos * x + sin * y; out[1] = b[o + B.y] - sin * x - cos * y; out[2] = b[o + B.angle];
    return out;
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

  writeVelocity<T extends { [index: number]: number }>(handle: number, out: T): T {
    const b = this.#store.bodies, o = this.#store.bodySlots.require(handle) * BODY_STRIDE;
    out[0] = b[o + B.vx]; out[1] = b[o + B.vy]; out[2] = b[o + B.omega];
    return out;
  }

  setPose(handle: number, x: number, y: number, angle: number): void {
    const store = this.#store, slot = store.bodySlots.require(handle), o = slot * BODY_STRIDE, b = store.bodies;
    finite(x, 'body x'); finite(y, 'body y'); finite(angle, 'body angle');
    b[o + B.angle] = wrapAngle(angle % TWO_PI);
    store.rotateBody(o);
    const lx = b[o + B.localX], ly = b[o + B.localY];
    b[o + B.x] = x + b[o + B.cos] * lx - b[o + B.sin] * ly;
    b[o + B.y] = y + b[o + B.sin] * lx + b[o + B.cos] * ly;
    this.#wake(o);
    this.#contacts.wakeNeighbors(store, handle);
    this.#updateBodyColliders(slot);
  }

  setVelocity(handle: number, x: number, y: number, angular = 0): void {
    const b = this.#store.bodies, o = this.#store.bodySlots.require(handle) * BODY_STRIDE;
    finite(x, 'velocity x'); finite(y, 'velocity y'); finite(angular, 'angular velocity');
    if (b[o + B.type] === STATIC) return;
    b[o + B.vx] = x; b[o + B.vy] = y; b[o + B.omega] = b[o + B.lock] ? 0 : angular;
    this.#wake(o);
  }

  getMass(handle: number): number {
    const value = this.#store.bodies[this.#store.bodySlots.require(handle) * BODY_STRIDE + B.invMass];
    return value > 0 ? 1 / value : Infinity;
  }

  getInertia(handle: number): number {
    const value = this.#store.bodies[this.#store.bodySlots.require(handle) * BODY_STRIDE + B.invInertia];
    return value > 0 ? 1 / value : Infinity;
  }

  applyForce(handle: number, x: number, y: number, px?: number, py?: number): void {
    const b = this.#store.bodies, o = this.#store.bodySlots.require(handle) * BODY_STRIDE;
    finite(x, 'force x'); finite(y, 'force y');
    const rx = finite(px ?? b[o + B.x], 'force point x') - b[o + B.x], ry = finite(py ?? b[o + B.y], 'force point y') - b[o + B.y];
    if (b[o + B.type] !== DYNAMIC) return;
    b[o + B.fx] += x; b[o + B.fy] += y; b[o + B.torque] += rx * y - ry * x;
    this.#wake(o);
  }

  applyImpulse(handle: number, x: number, y: number, px?: number, py?: number): void {
    const b = this.#store.bodies, o = this.#store.bodySlots.require(handle) * BODY_STRIDE;
    finite(x, 'impulse x'); finite(y, 'impulse y');
    const rx = finite(px ?? b[o + B.x], 'impulse point x') - b[o + B.x], ry = finite(py ?? b[o + B.y], 'impulse point y') - b[o + B.y];
    if (b[o + B.type] !== DYNAMIC) return;
    b[o + B.vx] += x * b[o + B.invMass]; b[o + B.vy] += y * b[o + B.invMass];
    b[o + B.omega] += (rx * y - ry * x) * b[o + B.invInertia];
    this.#wake(o);
  }

  #resetStep(): void {
    this.events.clear();
    this.#stats.steps = 0; this.#stats.droppedTime = 0; this.#stats.droppedContacts = 0; this.#stats.ccdHits = 0;
  }

  step(dt: number): number {
    nonnegative(dt, 'frame delta');
    this.#resetStep();
    const h = this.timestep, max = h * this.#maxSteps;
    const total = this.#clock[ACCUMULATOR] + dt;
    this.#clock[ACCUMULATOR] = Math.min(max, total);
    this.#stats.droppedTime = Math.max(0, total - max);
    while (this.#clock[ACCUMULATOR] + h * 1e-12 >= h && this.#stats.steps < this.#maxSteps) {
      this.#clock[ACCUMULATOR] = Math.max(0, this.#clock[ACCUMULATOR] - h);
      this.#tick();
    }
    return this.#stats.steps;
  }

  stepFixed(): void {
    this.#resetStep();
    this.#tick();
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
        b[o + B.angle] = wrapAngle((angle + b[o + B.omega] * h) % TWO_PI);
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

  queryPoint(options: PointQueryOptions2D): number[];
  queryPoint(x: number, y: number, out: Uint32Array, filter?: QueryFilter2D): number;
  queryPoint(x: number | PointQueryOptions2D, y?: number, out?: Uint32Array, filter?: QueryFilter2D): number | number[] {
    if (typeof x === 'number') return this.#query(x, y!, x, y!, out!, filter, true);
    const px = x.point[0], py = x.point[1];
    return this.#query(px, py, px, py, x.out ?? [], x.filter, true);
  }

  queryAabb(options: AabbQueryOptions2D): number[];
  queryAabb(minX: number, minY: number, maxX: number, maxY: number, out: Uint32Array, filter?: QueryFilter2D): number;
  queryAabb(minX: number | AabbQueryOptions2D, minY?: number, maxX?: number, maxY?: number, out?: Uint32Array, filter?: QueryFilter2D): number | number[] {
    if (typeof minX === 'number') return this.#query(minX, minY!, maxX!, maxY!, out!, filter, false);
    const { min, max } = minX;
    return this.#query(min[0], min[1], max[0], max[1], minX.out ?? [], minX.filter, false);
  }

  #query(x0: number, y0: number, x1: number, y1: number, out: Uint32Array | number[], filter: QueryFilter2D | undefined, point: boolean): number | number[] {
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
    if (Array.isArray(out)) { out.length = count; return out; }
    return count;
  }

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
    out.collider = 0; out.body = 0; out.fraction = 1; out.x = x1; out.y = y1; out.normalX = 0; out.normalY = 0;
    for (let i = 0; i < store.colliderSlots.capacity; i++) {
      const o = i * COLLIDER_STRIDE, handle = store.colliderSlots.handles[i];
      if (!handle || !queryAllows(c, o, category, mask, sensors) || c[o + C.minX] > maxX || c[o + C.minY] > maxY ||
        c[o + C.maxX] < minX || c[o + C.maxY] < minY) continue;
      hit.fraction = out.fraction;
      if (containsPoint2D(store, i, x0, y0)) {
        hit.fraction = 0; hit.nx = 0; hit.ny = 0;
      } else if (!castCollider2D(store, i, x0, y0, dx, dy, 0, hit)) continue;
      if (hit.fraction === out.fraction && out.collider !== 0) continue;
      out.collider = handle; out.body = store.bodySlots.handles[c[o + C.body]];
      out.fraction = hit.fraction; out.x = x0 + hit.fraction * dx; out.y = y0 + hit.fraction * dy;
      out.normalX = hit.nx; out.normalY = hit.ny;
      if (hit.fraction === 0) break;
    }
    return out.collider !== 0;
  }

  /** Writes collider outlines as consecutive x0, y0, x1, y1 segments and returns the segment count. */
  writeDebugLines(out: Float32Array | Float64Array): number {
    const store = this.#store, c = store.colliders, v = store.vertices, rotation = store.rotation;
    let offset = 0;
    for (let i = 0; i < store.colliderSlots.capacity; i++) {
      if (!store.colliderSlots.handles[i]) continue;
      const o = i * COLLIDER_STRIDE, n = c[o + C.count], first = i * VERTICES_STRIDE;
      const segments = n || 16, x = c[o + C.wx], y = c[o + C.wy], radius = c[o + C.radius];
      let px = n ? v[first] : x + radius, py = n ? v[first + 1] : y;
      for (let j = 1; j <= segments; j++) {
        if (offset + 4 > out.length) return offset / 4;
        const k = j % segments;
        let qx: number, qy: number;
        if (n) {
          qx = v[first + k * 2]; qy = v[first + k * 2 + 1];
        } else {
          rotation[0] = k * (TWO_PI / 16); sinCosInto(rotation, 0);
          qx = x + radius * rotation[1]; qy = y + radius * rotation[0];
        }
        out[offset++] = px; out[offset++] = py; out[offset++] = qx; out[offset++] = qy;
        px = qx; py = qy;
      }
    }
    return offset / 4;
  }

  hash(): number { return this.#state.hash(); }

  snapshot(out = new Uint8Array(this.snapshotBytes)): Uint8Array { return this.#state.snapshot(out); }

  #validSnapshot(read: (block: number, index: number) => number): boolean {
    const store = this.#store, frame = this.#contacts.frame;
    const tick = read(STATE_CLOCK, TICK), accumulator = read(STATE_CLOCK, ACCUMULATOR), count = read(STATE_CLOCK, CONTACT_COUNT);
    if (!Number.isSafeInteger(tick) || tick < 0 || accumulator < 0 || accumulator >= this.timestep ||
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

  restore(snapshot: Uint8Array): void {
    const state = this.#contacts.frame;
    this.#state.restore(snapshot, read => this.#validSnapshot(read));
    state.clear();
    state.count = this.#clock[CONTACT_COUNT];
    for (let i = 0; i < state.count; i++) state.insert(i);
    const store = this.#store;
    for (let slot = 0; slot < store.colliderSlots.capacity; slot++) {
      if (store.colliderSlots.handles[slot]) store.prepareCollider(slot);
    }
    store.updateColliders();
    this.#resetStep();
    this.#stats.contacts = state.count; this.#stats.broadPhaseChecks = 0; this.#stats.candidatePairs = 0; this.#stats.maxPenetration = 0;
  }
}
