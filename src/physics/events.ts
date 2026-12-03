// Preallocated event queue. The world clears it at the start of step(dt)
// and appends during every fixed step it runs; the game reads it afterwards.
// When it is full, further events are dropped and counted in `dropped`.

export const EVENT_CONTACT_BEGIN = 1;
export const EVENT_CONTACT_PERSIST = 2;
export const EVENT_CONTACT_END = 3;
export const EVENT_SENSOR_ENTER = 4;
export const EVENT_SENSOR_EXIT = 5;
export const EVENT_JOINT_BREAK = 6;
export const EVENT_WATER_ENTER = 7;
export const EVENT_WATER_EXIT = 8;

export class EventQueue {
  readonly capacity: number;
  count = 0;
  dropped = 0;
  readonly type: Uint8Array;
  /**
   * Collider handles (contact and sensor events), or the joint handle in
   * colliderA and 0 in colliderB (joint events). Handles, not slots, written
   * when the event is raised: one may be dead by the time the game reads it
   * (a body destroyed since; World.isColliderValid), but does not name the
   * object that reused its slot (World.generationLimit).
   */
  readonly colliderA: Int32Array;
  readonly colliderB: Int32Array;
  /** Body handles. */
  readonly bodyA: Int32Array;
  readonly bodyB: Int32Array;
  /** Volume handle for water events. The immersed body's handle is in bodyA. */
  readonly water: Int32Array;
  /** Representative contact point (deepest point), world. */
  readonly point: Float64Array;
  /** Contact normal from A to B. */
  readonly normal: Float64Array;
  /** Total normal impulse over the fixed step (N·s); for joint breaks, the force that broke it. */
  readonly impulse: Float64Array;
  /** Approach speed along the normal when the contact began (m/s). */
  readonly speed: Float64Array;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.type = new Uint8Array(capacity);
    this.colliderA = new Int32Array(capacity);
    this.colliderB = new Int32Array(capacity);
    this.bodyA = new Int32Array(capacity);
    this.bodyB = new Int32Array(capacity);
    this.water = new Int32Array(capacity);
    this.point = new Float64Array(3 * capacity);
    this.normal = new Float64Array(3 * capacity);
    this.impulse = new Float64Array(capacity);
    this.speed = new Float64Array(capacity);
  }

  clear(): void { this.count = 0; this.dropped = 0; }

  /** Appends an event (handles); returns its index in the queue, or −1 when full. */
  push(type: number, ca: number, cb: number, ba: number, bb: number): number {
    const i = this.count;
    if (i >= this.capacity) { this.dropped++; return -1; }
    this.count = i + 1;
    this.type[i] = type; this.colliderA[i] = ca; this.colliderB[i] = cb; this.bodyA[i] = ba; this.bodyB[i] = bb;
    this.water[i] = 0;
    this.point[3 * i] = 0; this.point[3 * i + 1] = 0; this.point[3 * i + 2] = 0;
    this.normal[3 * i] = 0; this.normal[3 * i + 1] = 0; this.normal[3 * i + 2] = 0;
    this.impulse[i] = 0; this.speed[i] = 0;
    return i;
  }

  pushWater(type: number, body: number, water: number): void {
    const i = this.push(type, 0, 0, body, 0);
    if (i >= 0) this.water[i] = water;
  }
}
