// Fixed-capacity handle pool: integer slots 0..capacity−1 handed out and
// returned without allocation. Capacity is decided at load time.

export interface IndexPool {
  readonly capacity: number;
  /** Number of live handles. */
  count: number;
  /** free[0..freeCount) holds released slots, reused LIFO. */
  readonly free: Int32Array;
  freeCount: number;
  /** Next never-used slot. */
  high: number;
  /** 1 when the slot is live. */
  readonly live: Uint8Array;
}

export function createIndexPool(capacity: number): IndexPool {
  return { capacity, count: 0, free: new Int32Array(capacity), freeCount: 0, high: 0, live: new Uint8Array(capacity) };
}

/** Returns a slot, or −1 when the pool is full. */
export function acquire(p: IndexPool): number {
  let i: number;
  if (p.freeCount > 0) i = p.free[--p.freeCount];
  else if (p.high < p.capacity) i = p.high++;
  else return -1;
  p.live[i] = 1;
  p.count++;
  return i;
}

export function release(p: IndexPool, i: number): void {
  if (i < 0 || i >= p.high || p.live[i] === 0) return;
  p.live[i] = 0;
  p.free[p.freeCount++] = i;
  p.count--;
}

export function reset(p: IndexPool): void {
  p.count = 0; p.freeCount = 0; p.high = 0;
  p.live.fill(0);
}
