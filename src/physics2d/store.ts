import { fail } from '../core/assert.ts';
import { handleSplit } from '../core/handle.ts';
import { nextGeneration } from '../core/handle-slots.ts';
import { sinCosInto } from '../core/math/deterministic-angle.ts';
import { MAX_POLYGON_VERTICES_2D } from './shapes.ts';

export const STATIC = 1, KINEMATIC = 2, DYNAMIC = 3;
export const B = {
  x: 0, y: 1, angle: 2, vx: 3, vy: 4, omega: 5, fx: 6, fy: 7, torque: 8,
  invMass: 9, invInertia: 10, localX: 11, localY: 12, sleepTime: 13,
  type: 14, asleep: 15, lock: 16, ccd: 17, gravityScale: 18, damping: 19, angularDamping: 20,
  cos: 21, sin: 22,
} as const;
export const BODY_STRIDE = 23;

export const C = {
  body: 0, x: 1, y: 2, angle: 3, density: 4, friction: 5, bounce: 6, sensor: 7, category: 8, mask: 9,
  radius: 10, count: 11, area: 12, inertia: 13, centerX: 14, centerY: 15,
  wx: 16, wy: 17, minX: 18, minY: 19, maxX: 20, maxY: 21,
} as const;
export const COLLIDER_STRIDE = 22;
export const VERTICES_STRIDE = 2 * MAX_POLYGON_VERTICES_2D;
const POLYGON_CACHE_STRIDE = 2 + MAX_POLYGON_VERTICES_2D;

export class Slots2D {
  readonly handles: Uint32Array;
  readonly generations: Uint32Array;
  readonly #mask: number;
  readonly #bits: number;
  readonly #limit: number;

  constructor(capacity: number) {
    this.handles = new Uint32Array(capacity);
    this.generations = new Uint32Array(capacity);
    const split = handleSplit(capacity);
    this.#bits = split.slotBits;
    this.#mask = (1 << this.#bits) - 1;
    this.#limit = split.genLimit;
  }

  get capacity(): number { return this.handles.length; }

  slot(handle: number): number {
    const slot = handle & this.#mask;
    return handle !== 0 && this.handles[slot] === handle ? slot : -1;
  }

  require(handle: number): number {
    const slot = this.slot(handle);
    if (slot < 0) fail('2D physics: stale or invalid handle');
    return slot;
  }

  matches(slot: number, handle: number, generation: number): boolean {
    return generation <= this.#limit && (handle === 0 || (generation > 0 && handle === ((generation << this.#bits) | slot)));
  }

  nextSlot(): number {
    const slot = this.handles.indexOf(0);
    if (slot === -1) fail('2D physics: fixed capacity exceeded');
    return slot;
  }

  acquire(slot = this.nextSlot()): number {
    const generation = nextGeneration(this.generations[slot], this.#limit);
    this.generations[slot] = generation;
    this.handles[slot] = (generation << this.#bits) | slot;
    return slot;
  }
}

export class Store2D {
  readonly bodies: Float64Array;
  readonly colliders: Float64Array;
  readonly bodySlots: Slots2D;
  readonly colliderSlots: Slots2D;
  readonly localVertices: Float64Array;
  readonly vertices: Float64Array;
  readonly normals: Float64Array;
  readonly rotation = new Float64Array(2);
  readonly #polygonCache: Float64Array;

  constructor(bodyCapacity: number, colliderCapacity: number) {
    this.bodies = new Float64Array(bodyCapacity * BODY_STRIDE);
    this.colliders = new Float64Array(colliderCapacity * COLLIDER_STRIDE);
    this.bodySlots = new Slots2D(bodyCapacity);
    this.colliderSlots = new Slots2D(colliderCapacity);
    this.localVertices = new Float64Array(colliderCapacity * VERTICES_STRIDE);
    this.vertices = new Float64Array(colliderCapacity * VERTICES_STRIDE);
    this.normals = new Float64Array(colliderCapacity * VERTICES_STRIDE);
    this.#polygonCache = new Float64Array(colliderCapacity * POLYGON_CACHE_STRIDE);
  }

  rotateBody(offset: number): void {
    this.rotation[0] = this.bodies[offset + B.angle];
    sinCosInto(this.rotation, 0);
    this.bodies[offset + B.sin] = this.rotation[0];
    this.bodies[offset + B.cos] = this.rotation[1];
  }

  /** Collider-local rotation and edge lengths only change on create or restore. */
  prepareCollider(slot: number): void {
    const c = this.colliders, o = slot * COLLIDER_STRIDE, count = c[o + C.count];
    if (count === 0) return;
    const cache = this.#polygonCache, at = slot * POLYGON_CACHE_STRIDE, local = this.localVertices;
    const first = slot * VERTICES_STRIDE;
    this.rotation[0] = c[o + C.angle];
    sinCosInto(this.rotation, 0);
    cache[at] = this.rotation[0]; cache[at + 1] = this.rotation[1];
    for (let i = 0; i < count; i++) {
      const a = first + i * 2, next = i + 1 === count ? first : a + 2;
      const ex = local[next] - local[a], ey = local[next + 1] - local[a + 1];
      cache[at + 2 + i] = 1 / Math.sqrt(ex * ex + ey * ey);
    }
  }

  updateColliders(movedBodies?: Uint8Array): void {
    for (let i = 0; i < this.colliderSlots.capacity; i++) {
      if (this.colliderSlots.handles[i] && (!movedBodies || movedBodies[this.colliders[i * COLLIDER_STRIDE + C.body]])) this.updateCollider(i);
    }
  }

  updateCollider(slot: number): void {
    const offset = slot * COLLIDER_STRIDE, c = this.colliders, b = this.bodies;
    const body = c[offset + C.body] * BODY_STRIDE;
    const x = c[offset + C.x] - b[body + B.localX], y = c[offset + C.y] - b[body + B.localY];
    const cos = b[body + B.cos], sin = b[body + B.sin];
    const wx = b[body + B.x] + cos * x - sin * y, wy = b[body + B.y] + sin * x + cos * y;
    c[offset + C.wx] = wx; c[offset + C.wy] = wy;
    const count = c[offset + C.count];
    if (!count) {
      const r = c[offset + C.radius];
      c[offset + C.minX] = wx - r; c[offset + C.minY] = wy - r;
      c[offset + C.maxX] = wx + r; c[offset + C.maxY] = wy + r;
      return;
    }
    const cache = this.#polygonCache, at = slot * POLYGON_CACHE_STRIDE;
    const rc = cache[at + 1] * cos - cache[at] * sin, rs = cache[at + 1] * sin + cache[at] * cos;
    const first = slot * VERTICES_STRIDE, v = this.vertices, local = this.localVertices, normals = this.normals;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < count; i++) {
      const a = first + i * 2, lx = local[a], ly = local[a + 1];
      const px = wx + rc * lx - rs * ly, py = wy + rs * lx + rc * ly;
      v[a] = px; v[a + 1] = py;
      minX = Math.min(minX, px); minY = Math.min(minY, py);
      maxX = Math.max(maxX, px); maxY = Math.max(maxY, py);
      const next = i + 1 === count ? first : a + 2;
      const ex = local[next] - lx, ey = local[next + 1] - ly;
      const invLength = cache[at + 2 + i];
      normals[a] = (rs * ex + rc * ey) * invLength;
      normals[a + 1] = (rs * ey - rc * ex) * invLength;
    }
    c[offset + C.minX] = minX; c[offset + C.minY] = minY;
    c[offset + C.maxX] = maxX; c[offset + C.maxY] = maxY;
  }
}
