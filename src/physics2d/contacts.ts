import { CONTACT_MARGIN, CONTACT_SLOP, Manifold2D, collide2D } from './collision.ts';
import { B, BODY_STRIDE, C, COLLIDER_STRIDE, DYNAMIC, KINEMATIC, type Store2D } from './store.ts';

export const CONTACT_BEGIN_2D = 1, CONTACT_END_2D = 2, SENSOR_ENTER_2D = 3, SENSOR_EXIT_2D = 4;

export class Events2D {
  count = 0;
  dropped = 0;
  readonly type: Uint8Array;
  readonly colliderA: Uint32Array;
  readonly colliderB: Uint32Array;
  readonly bodyA: Uint32Array;
  readonly bodyB: Uint32Array;
  /** Approach speed along the normal of a contact that began, m/s; 0 for the other events. */
  readonly speed: Float64Array;

  constructor(capacity: number) {
    this.type = new Uint8Array(capacity);
    this.speed = new Float64Array(capacity);
    this.colliderA = new Uint32Array(capacity); this.colliderB = new Uint32Array(capacity);
    this.bodyA = new Uint32Array(capacity); this.bodyB = new Uint32Array(capacity);
  }

  clear(): void { this.count = 0; this.dropped = 0; }

  push(type: number, pairs: Uint32Array, offset: number, speed = 0): void {
    if (this.count === this.type.length) { this.dropped++; return; }
    const index = this.count++;
    this.type[index] = type;
    this.speed[index] = speed;
    this.colliderA[index] = pairs[offset]; this.colliderB[index] = pairs[offset + 1];
    this.bodyA[index] = pairs[offset + 2]; this.bodyB[index] = pairs[offset + 3];
  }
}

const NX = 0, NY = 1, SENSOR = 2, COUNT = 3;
const FEATURE = 0, POINT_X = 1, POINT_Y = 2, DEPTH = 3, NORMAL_IMPULSE = 4, TANGENT_IMPULSE = 5;
const POINT_STRIDE = 6;
const RX_A = 0, RY_A = 1, RX_B = 2, RY_B = 3, NORMAL_MASS = 4, TANGENT_MASS = 5, TARGET = 6;
const SOLVE_STRIDE = 7;
// #impulse takes its doubles from Contacts2D's #args: a double passed to a call V8 does not inline is boxed, which
// cost 3-11 kB a step in a scene of box stacks. The sweeps keep their doubles in locals and call nothing.
const ARG_X = 0, ARG_Y = 1, ARGS = 2;
// Packed solver rows, one per manifold, and their points.
const P_A = 0, P_B = 1, P_NX = 2, P_NY = 3, P_COUNT = 4, P_WEIGHT = 5, P_FRICTION = 6, P_COUPLING = 7, P_INDEX = 8;
const P_MASS_A = 9, P_INERTIA_A = 10, P_MASS_B = 11, P_INERTIA_B = 12, P_POINTS = 13;
const Q_RX_A = 0, Q_RY_A = 1, Q_RX_B = 2, Q_RY_B = 3, Q_NORMAL_MASS = 4, Q_TANGENT_MASS = 5, Q_TARGET = 6, Q_DEPTH = 7;
const Q_NORMAL = 8, Q_TANGENT = 9, Q_STRIDE = 10;
const P_STRIDE = P_POINTS + 2 * Q_STRIDE;
const SOLVE_SPEED_TOLERANCE = 0.0001;
const MIN_RELAXED_SUPPORTS = 8;
const SUPPORT_ALIGNMENT = 0.8;
const NORMAL_RELAXATION = 1.6;

export class ContactFrame2D {
  readonly pairs: Uint32Array;
  readonly manifolds: Float64Array;
  readonly points: Float64Array;
  readonly table: Int32Array;
  readonly capacity: number;
  count = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.pairs = new Uint32Array(capacity * 4);
    this.manifolds = new Float64Array(capacity * 4);
    this.points = new Float64Array(capacity * 2 * POINT_STRIDE);
    this.table = new Int32Array(1 << (32 - Math.clz32(2 * capacity)));
    this.table.fill(-1);
  }

  clear(): void {
    this.count = 0;
    this.table.fill(-1);
  }

  find(a: number, b: number): number {
    const mask = this.table.length - 1;
    let slot = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77)) & mask;
    for (let item = this.table[slot]; item !== -1; item = this.table[slot]) {
      if (this.pairs[item * 4] === a && this.pairs[item * 4 + 1] === b) return item;
      slot = (slot + 1) & mask;
    }
    return -1;
  }

  /** The normal of manifold i times `sign`, and its first point, m. */
  writeHit(i: number, sign: number, normal: { x: number; y: number }, point: { x: number; y: number }): void {
    normal.x = sign * this.manifolds[i * 4 + NX]; normal.y = sign * this.manifolds[i * 4 + NY];
    const p = i * 2 * POINT_STRIDE;
    point.x = this.points[p + POINT_X]; point.y = this.points[p + POINT_Y];
  }

  insert(i: number): void {
    const mask = this.table.length - 1;
    const a = this.pairs[i * 4], b = this.pairs[i * 4 + 1];
    let slot = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77)) & mask;
    while (this.table[slot] !== -1) slot = (slot + 1) & mask;
    this.table[slot] = i;
  }
}

export function filtersMatch(c: Float64Array, a: number, b: number): boolean {
  return (c[a + C.mask] & c[b + C.category]) !== 0 && (c[b + C.mask] & c[a + C.category]) !== 0;
}

export class Contacts2D {
  readonly frame: ContactFrame2D;
  readonly #previous: ContactFrame2D;
  readonly #manifold = new Manifold2D();
  readonly #scratch = new Float64Array(4);
  readonly #args = new Float64Array(ARGS);
  readonly #solve: Float64Array;
  readonly #bodyOffsets: Int32Array;
  readonly #coupling: Float64Array;
  readonly #friction: Float64Array;
  readonly #order: Int32Array;
  readonly #seen: Uint8Array;
  readonly #parent: Int32Array;
  readonly #keepAwake: Uint8Array;
  readonly #supports: Uint32Array;
  readonly #supportCounts: Uint32Array;
  readonly #downX: number;
  readonly #downY: number;
  readonly #packed: Float64Array;
  #ordered = 0;
  #axis = 0;
  candidates = 0;
  broadPhaseChecks = 0;
  dropped = 0;
  maxPenetration = 0;

  constructor(bodyCapacity: number, colliderCapacity: number, capacity: number, gravityX: number, gravityY: number) {
    this.frame = new ContactFrame2D(capacity);
    this.#previous = new ContactFrame2D(capacity);
    this.#solve = new Float64Array(capacity * 2 * SOLVE_STRIDE);
    this.#bodyOffsets = new Int32Array(capacity * 2);
    this.#coupling = new Float64Array(capacity);
    this.#friction = new Float64Array(capacity);
    this.#order = new Int32Array(colliderCapacity);
    this.#seen = new Uint8Array(colliderCapacity);
    this.#parent = new Int32Array(bodyCapacity);
    this.#keepAwake = new Uint8Array(bodyCapacity);
    this.#supports = new Uint32Array(capacity);
    this.#supportCounts = new Uint32Array(bodyCapacity);
    this.#packed = new Float64Array(capacity * P_STRIDE);
    const scale = Math.max(Math.abs(gravityX), Math.abs(gravityY)) || 1;
    const x = gravityX / scale, y = gravityY / scale;
    const length = Math.sqrt(x * x + y * y) || 1;
    this.#downX = x / length;
    this.#downY = y / length;
  }

  #orderForSweep(store: Store2D): number {
    const c = store.colliders, handles = store.colliderSlots.handles, order = this.#order, seen = this.#seen;
    seen.fill(0);
    let count = 0;
    for (let i = 0; i < this.#ordered; i++) {
      const slot = order[i];
      if (handles[slot]) { order[count++] = slot; seen[slot] = 1; }
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, widths = 0, heights = 0;
    // Sum in slot order so restoring a world gives the same axis even when
    // its previous frame's sweep order is unavailable.
    for (let i = 0; i < handles.length; i++) {
      if (!handles[i]) continue;
      if (!seen[i]) order[count++] = i;
      const o = i * COLLIDER_STRIDE;
      const x0 = c[o + C.minX], x1 = c[o + C.maxX], y0 = c[o + C.minY], y1 = c[o + C.maxY];
      minX = Math.min(minX, x0); minY = Math.min(minY, y0);
      maxX = Math.max(maxX, x1); maxY = Math.max(maxY, y1);
      widths += x1 - x0 + CONTACT_MARGIN; heights += y1 - y0 + CONTACT_MARGIN;
    }
    // Estimated interval occupancy is summed interval length over span.
    // Sweep the less crowded projection, with X as the deterministic tie break.
    this.#axis = count > 1 && widths * (maxY - minY) > heights * (maxX - minX) ? 1 : 0;
    const min = C.minX + this.#axis;
    for (let i = 1; i < count; i++) {
      const key = order[i], x = c[key * COLLIDER_STRIDE + min];
      let j = i;
      for (; j > 0; j--) {
        const other = order[j - 1], ox = c[other * COLLIDER_STRIDE + min];
        if (ox < x || (ox === x && other < key)) break;
        order[j] = other;
      }
      order[j] = key;
    }
    this.#ordered = count;
    return count;
  }

  #savePrevious(): void {
    const from = this.frame, to = this.#previous;
    to.clear();
    to.count = from.count;
    for (let i = 0; i < from.count; i++) {
      const offset = i * 4;
      for (let j = 0; j < 4; j++) {
        to.pairs[offset + j] = from.pairs[offset + j];
        to.manifolds[offset + j] = from.manifolds[offset + j];
      }
      const point = i * 2 * POINT_STRIDE;
      for (let j = 0; j < 2 * POINT_STRIDE; j++) to.points[point + j] = from.points[point + j];
      to.insert(i);
    }
    from.clear();
  }

  detect(store: Store2D, events: Events2D): void {
    this.#savePrevious();
    this.candidates = 0; this.broadPhaseChecks = 0; this.dropped = 0; this.maxPenetration = 0;
    const c = store.colliders, bodies = store.bodies, count = this.#orderForSweep(store), order = this.#order;
    const sweepMin = C.minX + this.#axis, sweepMax = C.maxX + this.#axis;
    const otherMin = C.minY - this.#axis, otherMax = C.maxY - this.#axis;
    for (let i = 0; i < count; i++) {
      const a = order[i], ao = a * COLLIDER_STRIDE, ba = c[ao + C.body], at = bodies[ba * BODY_STRIDE + B.type];
      const right = c[ao + sweepMax] + CONTACT_MARGIN, low = c[ao + otherMin] - CONTACT_MARGIN, high = c[ao + otherMax] + CONTACT_MARGIN;
      for (let j = i + 1; j < count; j++) {
        const b = order[j], bo = b * COLLIDER_STRIDE, bb = c[bo + C.body];
        if (c[bo + sweepMin] > right) break;
        this.broadPhaseChecks++;
        if (ba === bb || c[bo + otherMin] > high || c[bo + otherMax] < low || !filtersMatch(c, ao, bo)) continue;
        const sensor = c[ao + C.sensor] || c[bo + C.sensor];
        if (!sensor && at !== DYNAMIC && bodies[bb * BODY_STRIDE + B.type] !== DYNAMIC) continue;
        this.candidates++;
        const first = Math.min(a, b), second = Math.max(a, b);
        collide2D(store, first, second, this.#manifold, this.#scratch);
        const result = this.#manifold;
        if (result.count > 0 && (!sensor || result.point[2] >= 0 || (result.count === 2 && result.point[5] >= 0))) {
          this.#append(store, first, second, sensor);
        }
      }
    }

    const old = this.#previous, next = this.frame;
    for (let i = 0; i < old.count; i++) {
      const o = i * 4;
      if (next.find(old.pairs[o], old.pairs[o + 1]) >= 0) continue;
      if (old.manifolds[o + SENSOR]) events.push(SENSOR_EXIT_2D, old.pairs, o);
      else {
        events.push(CONTACT_END_2D, old.pairs, o);
        this.#wake(store, old.pairs[o + 2]);
        this.#wake(store, old.pairs[o + 3]);
      }
    }
    for (let i = 0; i < next.count; i++) {
      const o = i * 4;
      if (old.find(next.pairs[o], next.pairs[o + 1]) >= 0) continue;
      if (next.manifolds[o + SENSOR]) events.push(SENSOR_ENTER_2D, next.pairs, o);
      else {
        events.push(CONTACT_BEGIN_2D, next.pairs, o, this.#approach(store, i));
        this.#wake(store, next.pairs[o + 2]);
        this.#wake(store, next.pairs[o + 3]);
      }
    }
  }

  #wake(store: Store2D, body: number): void {
    const slot = store.bodySlots.slot(body);
    if (slot < 0) return;
    const offset = slot * BODY_STRIDE;
    store.bodies[offset + B.asleep] = 0;
    store.bodies[offset + B.sleepTime] = 0;
  }

  wakeNeighbors(store: Store2D, body: number): void {
    const frame = this.frame;
    for (let i = 0; i < frame.count; i++) {
      const offset = i * 4;
      if (frame.manifolds[offset + SENSOR]) continue;
      const a = frame.pairs[offset + 2], b = frame.pairs[offset + 3];
      if (a === body) this.#wake(store, b);
      if (b === body) this.#wake(store, a);
    }
  }

  /** Speed at which the bodies of manifold i close along its normal at its first point, m/s. */
  #approach(store: Store2D, i: number): number {
    const f = this.frame, b = store.bodies, oa = this.#bodyOffsets[i * 2], ob = this.#bodyOffsets[i * 2 + 1];
    const nx = f.manifolds[i * 4 + NX], ny = f.manifolds[i * 4 + NY], p = i * 2 * POINT_STRIDE;
    const px = f.points[p + POINT_X], py = f.points[p + POINT_Y];
    const ax = px - b[oa + B.x], ay = py - b[oa + B.y], bx = px - b[ob + B.x], by = py - b[ob + B.y];
    const vx = b[oa + B.vx] - b[oa + B.omega] * ay - b[ob + B.vx] + b[ob + B.omega] * by;
    const vy = b[oa + B.vy] + b[oa + B.omega] * ax - b[ob + B.vy] - b[ob + B.omega] * bx;
    return vx * nx + vy * ny;
  }

  /** Keep a sweep's impact in the same pair table as discrete contacts. The solver already ran, so there is
   * no impulse to warm start. Next tick the pair either persists without another begin or gives one end. */
  impact(store: Store2D, events: Events2D, circle: number, target: number, nx: number, ny: number, speed: number): void {
    const a = Math.min(circle, target), b = Math.max(circle, target), frame = this.frame;
    const ids = store.colliderSlots.handles;
    if (frame.find(ids[a], ids[b]) >= 0) return;
    const c = circle * COLLIDER_STRIDE, o = store.colliders[c + C.body] * BODY_STRIDE;
    const radius = store.colliders[c + C.radius], m = this.#manifold;
    m.count = 1;
    // Cast normals point out of the target. Manifold normals point from the lower slot to the higher one.
    m.nx = a === circle ? -nx : nx; m.ny = a === circle ? -ny : ny;
    m.point[0] = store.bodies[o + B.x] - radius * nx;
    m.point[1] = store.bodies[o + B.y] - radius * ny;
    m.point[2] = 0;
    m.feature[0] = 0;
    const i = frame.count;
    this.#append(store, a, b, 0, true);
    if (frame.count > i) events.push(CONTACT_BEGIN_2D, frame.pairs, i * 4, speed);
  }

  #append(store: Store2D, a: number, b: number, sensor: number, swept = false): void {
    const frame = this.frame, old = this.#previous, result = this.#manifold, colliders = store.colliders;
    if (frame.count === frame.capacity) { this.dropped++; return; }
    const i = frame.count++, o = i * 4;
    const ca = store.colliderSlots.handles[a], cb = store.colliderSlots.handles[b];
    const ai = a * COLLIDER_STRIDE, bi = b * COLLIDER_STRIDE;
    const ba = colliders[ai + C.body], bb = colliders[bi + C.body];
    frame.pairs[o] = ca; frame.pairs[o + 1] = cb;
    frame.pairs[o + 2] = store.bodySlots.handles[ba]; frame.pairs[o + 3] = store.bodySlots.handles[bb];
    this.#bodyOffsets[i * 2] = ba * BODY_STRIDE; this.#bodyOffsets[i * 2 + 1] = bb * BODY_STRIDE;
    frame.manifolds[o + NX] = result.nx; frame.manifolds[o + NY] = result.ny;
    frame.manifolds[o + SENSOR] = sensor; frame.manifolds[o + COUNT] = result.count;
    this.#friction[i] = Math.sqrt(colliders[ai + C.friction] * colliders[bi + C.friction]);
    frame.insert(i);
    const prev = swept ? -1 : old.find(ca, cb) * 4;
    const comparable = prev >= 0 && old.manifolds[prev + NX] * result.nx + old.manifolds[prev + NY] * result.ny > 0.98;
    const start = i * 2 * POINT_STRIDE;
    frame.points.fill(0, start, start + POINT_STRIDE * 2);
    for (let j = 0; j < result.count; j++) {
      const p = start + j * POINT_STRIDE, depth = result.point[j * 3 + 2];
      frame.points[p + FEATURE] = result.feature[j];
      frame.points[p + POINT_X] = result.point[j * 3]; frame.points[p + POINT_Y] = result.point[j * 3 + 1];
      frame.points[p + DEPTH] = depth;
      if (!sensor) this.maxPenetration = Math.max(this.maxPenetration, depth);
      if (!comparable || sensor) continue;
      const oldPoint = (prev >>> 2) * 2 * POINT_STRIDE;
      for (let k = 0; k < old.manifolds[prev + COUNT]; k++) {
        const op = oldPoint + k * POINT_STRIDE;
        if (old.points[op + FEATURE] !== result.feature[j]) continue;
        frame.points[p + NORMAL_IMPULSE] = old.points[op + NORMAL_IMPULSE];
        frame.points[p + TANGENT_IMPULSE] = old.points[op + TANGENT_IMPULSE];
        break;
      }
    }
  }

  #root(slot: number): number {
    const parent = this.#parent;
    while (parent[slot] !== slot) { parent[slot] = parent[parent[slot]]; slot = parent[slot]; }
    return slot;
  }

  #connectBodies(bodies: Float64Array): void {
    const parent = this.#parent, frame = this.frame;
    for (let i = 0; i < parent.length; i++) parent[i] = i;
    for (let i = 0; i < frame.count; i++) {
      if (frame.manifolds[i * 4 + SENSOR]) continue;
      const a = this.#bodyOffsets[i * 2], b = this.#bodyOffsets[i * 2 + 1];
      if (bodies[a + B.type] === DYNAMIC && bodies[b + B.type] === DYNAMIC) {
        const ra = this.#root(a / BODY_STRIDE), rb = this.#root(b / BODY_STRIDE);
        parent[Math.max(ra, rb)] = Math.min(ra, rb);
      }
    }
  }

  wakeIslands(store: Store2D): void {
    const active = this.#keepAwake, bodies = store.bodies, frame = this.frame;
    this.#connectBodies(bodies);
    active.fill(0);
    for (let i = 0; i < store.bodySlots.capacity; i++) {
      const o = i * BODY_STRIDE;
      if (bodies[o + B.type] === DYNAMIC && !bodies[o + B.asleep]) active[this.#root(i)] = 1;
    }
    for (let i = 0; i < frame.count; i++) {
      if (frame.manifolds[i * 4 + SENSOR]) continue;
      const a = this.#bodyOffsets[i * 2], b = this.#bodyOffsets[i * 2 + 1];
      if (bodies[a + B.type] === DYNAMIC && movingKinematic(bodies, b)) active[this.#root(a / BODY_STRIDE)] = 1;
      if (bodies[b + B.type] === DYNAMIC && movingKinematic(bodies, a)) active[this.#root(b / BODY_STRIDE)] = 1;
    }
    for (let i = 0; i < store.bodySlots.capacity; i++) {
      const o = i * BODY_STRIDE;
      if (bodies[o + B.type] === DYNAMIC && bodies[o + B.asleep] && active[this.#root(i)]) {
        bodies[o + B.asleep] = 0; bodies[o + B.sleepTime] = 0;
      }
    }
  }

  sleepIslands(store: Store2D, h: number, delay: number, speed: number): void {
    const b = store.bodies, active = this.#keepAwake, limit = speed * speed;
    active.fill(0);
    for (let i = 0; i < this.frame.count; i++) {
      if (this.frame.manifolds[i * 4 + SENSOR]) continue;
      const a = this.#bodyOffsets[i * 2], other = this.#bodyOffsets[i * 2 + 1];
      if (b[a + B.type] === DYNAMIC && movingKinematic(b, other)) active[this.#root(a / BODY_STRIDE)] = 1;
      if (b[other + B.type] === DYNAMIC && movingKinematic(b, a)) active[this.#root(other / BODY_STRIDE)] = 1;
    }
    for (let i = 0; i < store.bodySlots.capacity; i++) {
      const o = i * BODY_STRIDE;
      if (b[o + B.type] !== DYNAMIC || b[o + B.asleep]) continue;
      const vx = b[o + B.vx], vy = b[o + B.vy], w = b[o + B.omega];
      b[o + B.sleepTime] = vx * vx + vy * vy <= limit && Math.abs(w) <= 2 * speed ? b[o + B.sleepTime] + h : 0;
      if (b[o + B.sleepTime] < delay) active[this.#root(i)] = 1;
    }
    for (let i = 0; i < store.bodySlots.capacity; i++) {
      const o = i * BODY_STRIDE;
      if (b[o + B.type] === DYNAMIC && !active[this.#root(i)]) {
        b[o + B.asleep] = 1;
        b[o + B.vx] = 0; b[o + B.vy] = 0; b[o + B.omega] = 0;
      }
    }
  }

  #markSupportIslands(bodies: Float64Array, islandsReady: boolean): void {
    if (!islandsReady) this.#connectBodies(bodies);
    const supports = this.#supports, counts = this.#supportCounts;
    counts.fill(0);
    for (let i = 0; i < this.frame.count; i++) {
      if (!supports[i]) continue;
      const a = this.#bodyOffsets[i * 2], b = this.#bodyOffsets[i * 2 + 1];
      const root = this.#root((bodies[a + B.type] === DYNAMIC ? a : b) / BODY_STRIDE);
      supports[i] = root + 1;
      counts[root]++;
    }
    // Sharing a floor does not combine unrelated dynamic support islands.
    for (let i = 0; i < this.frame.count; i++) {
      if (supports[i] && counts[supports[i] - 1] < MIN_RELAXED_SUPPORTS) supports[i] = 0;
    }
  }

  solve(store: Store2D, h: number, iterations: number, islandsReady: boolean): void {
    const frame = this.frame, bodies = store.bodies, data = this.#solve;
    const countSupports = frame.count >= MIN_RELAXED_SUPPORTS && (this.#downX !== 0 || this.#downY !== 0);
    let supports = 0;
    for (let i = 0; i < frame.count; i++) {
      this.#prepare(store, i, h, countSupports);
      if (countSupports) supports += this.#supports[i];
    }
    const relax = supports >= MIN_RELAXED_SUPPORTS;
    if (relax) this.#markSupportIslands(bodies, islandsReady);
    // Pack each manifold into one row in solver order, so a sweep reads one array front to back and keeps both
    // bodies' velocities in locals. The arithmetic is that of #speed, #impulse and #solveBlock, in the same order.
    const rows = this.#packed, points = frame.points;
    let end = 0;
    for (let i = 0; i < frame.count; i++) {
      const o = i * 4;
      if (frame.manifolds[o + SENSOR]) continue;
      const a = this.#bodyOffsets[i * 2], b = this.#bodyOffsets[i * 2 + 1], count = frame.manifolds[o + COUNT];
      rows[end + P_A] = a; rows[end + P_B] = b;
      rows[end + P_NX] = frame.manifolds[o + NX]; rows[end + P_NY] = frame.manifolds[o + NY]; rows[end + P_COUNT] = count;
      rows[end + P_WEIGHT] = relax && this.#supports[i] ? NORMAL_RELAXATION : 1;
      rows[end + P_FRICTION] = this.#friction[i]; rows[end + P_COUPLING] = this.#coupling[i]; rows[end + P_INDEX] = i;
      rows[end + P_MASS_A] = bodies[a + B.invMass]; rows[end + P_INERTIA_A] = bodies[a + B.invInertia];
      rows[end + P_MASS_B] = bodies[b + B.invMass]; rows[end + P_INERTIA_B] = bodies[b + B.invInertia];
      for (let j = 0; j < count; j++) {
        const q = end + P_POINTS + j * Q_STRIDE, p = (i * 2 + j) * POINT_STRIDE, s = (i * 2 + j) * SOLVE_STRIDE;
        rows[q + Q_RX_A] = data[s + RX_A]; rows[q + Q_RY_A] = data[s + RY_A];
        rows[q + Q_RX_B] = data[s + RX_B]; rows[q + Q_RY_B] = data[s + RY_B];
        rows[q + Q_NORMAL_MASS] = data[s + NORMAL_MASS]; rows[q + Q_TANGENT_MASS] = data[s + TANGENT_MASS];
        rows[q + Q_TARGET] = data[s + TARGET]; rows[q + Q_DEPTH] = points[p + DEPTH];
        rows[q + Q_NORMAL] = points[p + NORMAL_IMPULSE]; rows[q + Q_TANGENT] = points[p + TANGENT_IMPULSE];
      }
      end += P_STRIDE;
    }
    let quietSweeps = 0;
    for (let iteration = 0; iteration < iterations && quietSweeps < 2; iteration++) {
      // One correction above the tolerance settles the convergence check for this sweep.
      let quiet = true;
      for (let r = 0; r < end; r += P_STRIDE) {
        const a = rows[r + P_A], b = rows[r + P_B], nx = rows[r + P_NX], ny = rows[r + P_NY], count = rows[r + P_COUNT];
        const weight = rows[r + P_WEIGHT], ma = rows[r + P_MASS_A], ia = rows[r + P_INERTIA_A];
        const mb = rows[r + P_MASS_B], ib = rows[r + P_INERTIA_B];
        let vax = bodies[a + B.vx], vay = bodies[a + B.vy], wa = bodies[a + B.omega];
        let vbx = bodies[b + B.vx], vby = bodies[b + B.vy], wb = bodies[b + B.omega];
        let block = false;
        if (count === 2) {
          // The two-point block solve along the normal, with relaxation weight.
          const s = r + P_POINTS, t = s + Q_STRIDE;
          const mass1 = rows[s + Q_NORMAL_MASS], mass2 = rows[t + Q_NORMAL_MASS];
          if (mass1 !== 0 && mass2 !== 0) {
            const k1 = 1 / mass1, k2 = 1 / mass2, cross = rows[r + P_COUPLING];
            const determinant = k1 * k2 - cross * cross;
            if (!(determinant < 1e-4 * k1 * k2)) {
              const old1 = rows[s + Q_NORMAL], old2 = rows[t + Q_NORMAL];
              const ax1 = rows[s + Q_RX_A], ay1 = rows[s + Q_RY_A], bx1 = rows[s + Q_RX_B], by1 = rows[s + Q_RY_B];
              const ax2 = rows[t + Q_RX_A], ay2 = rows[t + Q_RY_A], bx2 = rows[t + Q_RX_B], by2 = rows[t + Q_RY_B];
              const speed1 = nx * (vbx - vax) + ny * (vby - vay) + wb * (bx1 * ny - by1 * nx) - wa * (ax1 * ny - ay1 * nx);
              const v1 = speed1 - rows[s + Q_TARGET] - k1 * old1 - cross * old2;
              const speed2 = nx * (vbx - vax) + ny * (vby - vay) + wb * (bx2 * ny - by2 * nx) - wa * (ax2 * ny - ay2 * nx);
              const v2 = speed2 - rows[t + Q_TARGET] - cross * old1 - k2 * old2;
              // Enumerate which constraints stay active in the two-point manifold.
              // The complement of a positive impulse is zero normal-speed error.
              let now1 = (cross * v2 - k2 * v1) / determinant, now2 = (cross * v1 - k1 * v2) / determinant;
              block = true;
              if (now1 < 0 || now2 < 0) {
                now1 = -v1 * mass1; now2 = 0;
                if (now1 < 0 || cross * now1 + v2 < 0) {
                  now1 = 0; now2 = -v2 * mass2;
                  if (now2 < 0 || cross * now2 + v1 < 0) {
                    if (v1 < 0 || v2 < 0) block = false;
                    now2 = 0;
                  }
                }
              }
              if (block) {
                // Over-relax the normal correction along dense support chains and keep
                // accumulated impulses nonnegative so contacts cannot pull on bodies.
                if (weight !== 1) {
                  now1 = Math.max(0, old1 + weight * (now1 - old1));
                  now2 = Math.max(0, old2 + weight * (now2 - old2));
                }
                rows[s + Q_NORMAL] = now1; rows[t + Q_NORMAL] = now2;
                const delta1 = now1 - old1, delta2 = now2 - old2;
                if (quiet) quiet = Math.abs(delta1) * k1 <= SOLVE_SPEED_TOLERANCE && Math.abs(delta2) * k2 <= SOLVE_SPEED_TOLERANCE;
                if (delta1 !== 0) {
                  const x = nx * delta1, y = ny * delta1;
                  vax -= x * ma; vay -= y * ma; wa -= (ax1 * y - ay1 * x) * ia;
                  vbx += x * mb; vby += y * mb; wb += (bx1 * y - by1 * x) * ib;
                }
                if (delta2 !== 0) {
                  const x = nx * delta2, y = ny * delta2;
                  vax -= x * ma; vay -= y * ma; wa -= (ax2 * y - ay2 * x) * ia;
                  vbx += x * mb; vby += y * mb; wb += (bx2 * y - by2 * x) * ib;
                }
              }
            }
          }
        }
        for (let j = 0; j < count; j++) {
          const q = r + P_POINTS + j * Q_STRIDE, massN = rows[q + Q_NORMAL_MASS];
          if (massN === 0) continue;
          const normal = rows[q + Q_NORMAL], tangent = rows[q + Q_TANGENT], massT = rows[q + Q_TANGENT_MASS];
          const ax = rows[q + Q_RX_A], ay = rows[q + Q_RY_A], bx = rows[q + Q_RX_B], by = rows[q + Q_RY_B];
          let newNormal = normal;
          if (!block) {
            const speed = nx * (vbx - vax) + ny * (vby - vay) + wb * (bx * ny - by * nx) - wa * (ax * ny - ay * nx);
            newNormal = Math.max(0, normal + (rows[q + Q_TARGET] - speed) * massN * weight);
          }
          const deltaN = newNormal - normal;
          if (deltaN !== 0) {
            if (quiet) quiet = Math.abs(deltaN) / massN <= SOLVE_SPEED_TOLERANCE;
            const x = nx * deltaN, y = ny * deltaN;
            vax -= x * ma; vay -= y * ma; wa -= (ax * y - ay * x) * ia;
            vbx += x * mb; vby += y * mb; wb += (bx * y - by * x) * ib;
          }
          const limit = rows[q + Q_DEPTH] >= -CONTACT_SLOP ? rows[r + P_FRICTION] * newNormal : 0;
          const tx = -ny, ty = nx;
          const slide = tx * (vbx - vax) + ty * (vby - vay) + wb * (bx * ty - by * tx) - wa * (ax * ty - ay * tx);
          const newTangent = Math.max(-limit, Math.min(limit, tangent - slide * massT));
          const deltaT = newTangent - tangent;
          rows[q + Q_NORMAL] = newNormal; rows[q + Q_TANGENT] = newTangent;
          if (deltaT !== 0) {
            if (quiet) quiet = Math.abs(deltaT) / massT <= SOLVE_SPEED_TOLERANCE;
            const x = -ny * deltaT, y = nx * deltaT;
            vax -= x * ma; vay -= y * ma; wa -= (ax * y - ay * x) * ia;
            vbx += x * mb; vby += y * mb; wb += (bx * y - by * x) * ib;
          }
        }
        bodies[a + B.vx] = vax; bodies[a + B.vy] = vay; bodies[a + B.omega] = wa;
        bodies[b + B.vx] = vbx; bodies[b + B.vy] = vby; bodies[b + B.omega] = wb;
      }
      if (quiet) quietSweeps++;
      else quietSweeps = 0;
    }
    for (let r = 0; r < end; r += P_STRIDE) {
      const i = rows[r + P_INDEX], count = rows[r + P_COUNT];
      for (let j = 0; j < count; j++) {
        const q = r + P_POINTS + j * Q_STRIDE, p = (i * 2 + j) * POINT_STRIDE;
        points[p + NORMAL_IMPULSE] = rows[q + Q_NORMAL]; points[p + TANGENT_IMPULSE] = rows[q + Q_TANGENT];
      }
    }
  }

  #prepare(store: Store2D, i: number, h: number, countSupports: boolean): void {
    const frame = this.frame, o = i * 4, data = this.#solve, bodies = store.bodies, args = this.#args;
    if (countSupports) this.#supports[i] = 0;
    if (frame.manifolds[o + SENSOR]) return;
    const a = this.#bodyOffsets[i * 2], b = this.#bodyOffsets[i * 2 + 1];
    const bothInactive = (bodies[a + B.type] !== DYNAMIC || bodies[a + B.asleep]) && (bodies[b + B.type] !== DYNAMIC || bodies[b + B.asleep]);
    const nx = frame.manifolds[o + NX], ny = frame.manifolds[o + NY];
    const ai = store.colliderSlots.slot(frame.pairs[o]) * COLLIDER_STRIDE;
    const bi = store.colliderSlots.slot(frame.pairs[o + 1]) * COLLIDER_STRIDE;
    const restitution = Math.max(store.colliders[ai + C.bounce], store.colliders[bi + C.bounce]);
    if (countSupports && !bothInactive && restitution === 0 && frame.manifolds[o + COUNT] === 2) {
      const alignment = Math.abs(nx * this.#downX + ny * this.#downY);
      if (alignment > SUPPORT_ALIGNMENT &&
        (bodies[a + B.type] !== DYNAMIC || bodies[a + B.gravityScale] > 0) &&
        (bodies[b + B.type] !== DYNAMIC || bodies[b + B.gravityScale] > 0)) this.#supports[i] = 1;
    }
    const mass = bodies[a + B.invMass] + bodies[b + B.invMass], ia = bodies[a + B.invInertia], ib = bodies[b + B.invInertia];
    for (let j = 0; j < frame.manifolds[o + COUNT]; j++) {
      const index = i * 2 + j, p = index * POINT_STRIDE, s = index * SOLVE_STRIDE;
      if (bothInactive) { data[s + NORMAL_MASS] = 0; continue; }
      const x = frame.points[p + POINT_X], y = frame.points[p + POINT_Y];
      const ax = x - bodies[a + B.x], ay = y - bodies[a + B.y], bx = x - bodies[b + B.x], by = y - bodies[b + B.y];
      data[s + RX_A] = ax; data[s + RY_A] = ay; data[s + RX_B] = bx; data[s + RY_B] = by;
      const an = ax * ny - ay * nx, bn = bx * ny - by * nx, at = ax * nx + ay * ny, bt = bx * nx + by * ny;
      data[s + NORMAL_MASS] = 1 / (mass + an * an * ia + bn * bn * ib);
      data[s + TANGENT_MASS] = 1 / (mass + at * at * ia + bt * bt * ib);
      const speed = nx * (bodies[b + B.vx] - bodies[a + B.vx]) + ny * (bodies[b + B.vy] - bodies[a + B.vy]) +
        bodies[b + B.omega] * bn - bodies[a + B.omega] * an;
      const depth = frame.points[p + DEPTH];
      if (depth < -CONTACT_SLOP) frame.points[p + TANGENT_IMPULSE] = 0;
      const bias = depth < 0 ? depth / h : Math.min(1, 0.3 * Math.max(0, depth - CONTACT_SLOP) / h);
      data[s + TARGET] = restitution > 0 && speed < -1 && depth >= speed * h ? Math.max(bias, -restitution * speed) : bias;
      if (j === 1) {
        const prev = s - SOLVE_STRIDE;
        const prevA = data[prev + RX_A] * ny - data[prev + RY_A] * nx;
        const prevB = data[prev + RX_B] * ny - data[prev + RY_B] * nx;
        this.#coupling[i] = mass + ia * prevA * an + ib * prevB * bn;
      }
    }
    for (let j = 0; j < frame.manifolds[o + COUNT]; j++) {
      const index = i * 2 + j, p = index * POINT_STRIDE, s = index * SOLVE_STRIDE;
      if (data[s + NORMAL_MASS] === 0) continue;
      const normal = frame.points[p + NORMAL_IMPULSE], tangent = frame.points[p + TANGENT_IMPULSE];
      args[ARG_X] = nx * normal - ny * tangent; args[ARG_Y] = ny * normal + nx * tangent;
      this.#impulse(bodies, a, b, s);
    }
  }

  /** Applies the impulse (#args X, Y) at contact point s to bodies a and b. */
  #impulse(bodies: Float64Array, a: number, b: number, s: number): void {
    const data = this.#solve, args = this.#args, x = args[ARG_X], y = args[ARG_Y];
    bodies[a + B.vx] -= x * bodies[a + B.invMass];
    bodies[a + B.vy] -= y * bodies[a + B.invMass];
    bodies[a + B.omega] -= (data[s + RX_A] * y - data[s + RY_A] * x) * bodies[a + B.invInertia];
    bodies[b + B.vx] += x * bodies[b + B.invMass];
    bodies[b + B.vy] += y * bodies[b + B.invMass];
    bodies[b + B.omega] += (data[s + RX_B] * y - data[s + RY_B] * x) * bodies[b + B.invInertia];
  }
}

function movingKinematic(b: Float64Array, offset: number): boolean {
  return b[offset + B.type] === KINEMATIC && (b[offset + B.vx] !== 0 || b[offset + B.vy] !== 0 || b[offset + B.omega] !== 0);
}
