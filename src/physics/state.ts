// Every piece of mutable simulation state lives in a typed array created
// through a StateRegistry. Snapshots copy the registered arrays byte for byte,
// so restoring one reproduces the simulation exactly, including warm-start
// impulses, the broad-phase tree, free lists and sleep timers. Scratch arrays
// that are rebuilt every step are created directly and never registered.

import { fail } from '../core/assert.ts';

export type StateArray = Float64Array | Int32Array | Uint32Array | Uint8Array;

export class StateRegistry {
  readonly arrays: StateArray[] = [];
  /** The value each array was filled with when it was made, for reset(). */
  private readonly fills: number[] = [];
  private bytes = 0;

  f64(n: number): Float64Array { const a = new Float64Array(n); this.add(a, 0); return a; }
  i32(n: number, fill = 0): Int32Array { const a = new Int32Array(n); if (fill !== 0) a.fill(fill); this.add(a, fill); return a; }
  u32(n: number): Uint32Array { const a = new Uint32Array(n); this.add(a, 0); return a; }
  u8(n: number): Uint8Array { const a = new Uint8Array(n); this.add(a, 0); return a; }

  private add(a: StateArray, fill: number): void {
    this.arrays.push(a);
    this.fills.push(fill);
    this.bytes += (a.byteLength + 7) & ~7;
  }

  /** Fills every array with the value it was made with. */
  reset(): void {
    for (let i = 0; i < this.arrays.length; i++) this.arrays[i].fill(this.fills[i]);
  }

  /**
   * Replaces a registered array by a new one of `n` elements of the same type,
   * copying the old contents (truncated or padded with `fill`). Used when a
   * store grows; it allocates, so it only happens when a capacity is reached.
   */
  resize<T extends StateArray>(old: T, n: number, fill = 0): T {
    const i = this.arrays.indexOf(old);
    if (i < 0) fail('physics: resizing an unregistered array');
    const C = old.constructor as { new(n: number): T };
    const a = new C(n);
    if (fill !== 0) a.fill(fill);
    a.set(old.length <= n ? old : old.subarray(0, n) as T);
    this.bytes += ((a.byteLength + 7) & ~7) - ((old.byteLength + 7) & ~7);
    this.arrays[i] = a;
    return a;
  }

  get byteLength(): number { return this.bytes; }

  /** Copies all registered state into `out` from byte `o` on (allocated when omitted). */
  snapshot(out?: Uint8Array, o = 0): Uint8Array {
    const buf = out ?? new Uint8Array(this.bytes);
    if (buf.byteLength < o + this.bytes) fail(`physics snapshot: buffer of ${buf.byteLength} bytes, need ${o + this.bytes}`);
    for (let i = 0; i < this.arrays.length; i++) {
      const a = this.arrays[i];
      buf.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), o);
      o += (a.byteLength + 7) & ~7;
    }
    return buf;
  }

  /** Copies the state back from byte `o` of `buf`; the caller has checked the layout and the length. */
  restore(buf: Uint8Array, o = 0): void {
    for (let i = 0; i < this.arrays.length; i++) {
      const a = this.arrays[i];
      new Uint8Array(a.buffer, a.byteOffset, a.byteLength).set(buf.subarray(o, o + a.byteLength));
      o += (a.byteLength + 7) & ~7;
    }
  }
}

/** FNV-1a over 32-bit words; deterministic and allocation-free. */
export function hashWords(h: number, words: Uint32Array, start: number, end: number): number {
  for (let i = start; i < end; i++) {
    h = Math.imul(h ^ words[i], 16777619);
  }
  return h >>> 0;
}
