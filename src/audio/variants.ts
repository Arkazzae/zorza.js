// Variant selection and the module's random numbers.
//
// 'random' never repeats the previous pick (with two or more variants),
// 'round-robin' cycles in order, 'shuffle' plays every variant once per round
// in random order and never repeats across the round boundary.

import type { SelectMode } from './types.ts';

/** Seeded PRNG (mulberry32): deterministic, allocation-free. */
export class Rng {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0; }
  seed(seed: number): void { this.s = seed >>> 0; }
  /** Uniform in [0, 1). */
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** Integer in [0, n). */
  int(n: number): number { return Math.floor(this.next() * n); }
  /** Uniform in [−a, a]. */
  spread(a: number): number { return a === 0 ? 0 : (this.next() * 2 - 1) * a; }
}

export class VariantPicker {
  readonly mode: SelectMode;
  readonly count: number;
  last = -1;
  private readonly bag: Uint16Array;
  private bagPos: number;

  constructor(count: number, mode: SelectMode) {
    this.count = count;
    this.mode = mode;
    this.bag = new Uint16Array(Math.max(1, count));
    this.bagPos = count; // empty: refilled on first pick
  }

  pick(rng: Rng): number {
    const n = this.count;
    if (n <= 1) return (this.last = 0);
    let i: number;
    switch (this.mode) {
      case 'round-robin':
        i = (this.last + 1) % n;
        break;
      case 'shuffle':
        if (this.bagPos >= n) this.refill(rng);
        i = this.bag[this.bagPos++];
        break;
      default: {
        // Draw from n − 1 slots and skip over the previous pick.
        if (this.last < 0) { i = rng.int(n); break; }
        i = rng.int(n - 1);
        if (i >= this.last) i++;
      }
    }
    return (this.last = i);
  }

  private refill(rng: Rng): void {
    const n = this.count, bag = this.bag;
    for (let i = 0; i < n; i++) bag[i] = i;
    for (let i = n - 1; i > 0; i--) {
      const j = rng.int(i + 1);
      const t = bag[i]; bag[i] = bag[j]; bag[j] = t;
    }
    // No repeat across the round boundary.
    if (bag[0] === this.last) { const j = 1 + rng.int(n - 1); const t = bag[0]; bag[0] = bag[j]; bag[j] = t; }
    this.bagPos = 0;
  }

  reset(): void { this.last = -1; this.bagPos = this.count; }
}
