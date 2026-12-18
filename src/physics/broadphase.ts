// Height-balanced spatial hierarchy. The snapshot stores every link, bound
// and proxy handle, so restore also recovers the traversal order.

import { fail } from '../core/assert.ts';
import type { StateRegistry } from './state.ts';

const NULL = -1;

export class AabbTree {
  readonly capacity: number;
  /** minX, minY, minZ, maxX, maxY, maxZ per node. */
  readonly box: Float64Array;
  readonly parent: Int32Array;
  readonly child1: Int32Array;
  readonly child2: Int32Array;
  /** Leaf = 0, free node = −1. */
  readonly height: Int32Array;
  /** Collider index of a leaf. */
  readonly data: Int32Array;
  /** [root, free list head, node count, leaf count] */
  private readonly meta: Int32Array;
  /** Traversal stack (scratch). */
  readonly stack: Int32Array;

  constructor(reg: StateRegistry, capacity: number) {
    this.capacity = capacity;
    this.box = reg.f64(capacity * 6);
    this.parent = reg.i32(capacity, NULL);
    this.child1 = reg.i32(capacity, NULL);
    this.child2 = reg.i32(capacity, NULL);
    this.height = reg.i32(capacity, -1);
    this.data = reg.i32(capacity, NULL);
    this.meta = reg.i32(4);
    this.stack = new Int32Array(Math.max(64, capacity));
    // Free list through `parent`.
    for (let i = 0; i < capacity; i++) this.parent[i] = i + 1 < capacity ? i + 1 : NULL;
    this.meta[0] = NULL; this.meta[1] = 0;
  }

  get root(): number { return this.meta[0]; }
  private set root(v: number) { this.meta[0] = v; }
  get nodeCount(): number { return this.meta[2]; }
  get leafCount(): number { return this.meta[3]; }

  private claim(): number {
    const node = this.meta[1];
    if (node < 0) fail('physics: broad-phase tree is full; raise maxColliders');
    this.meta[1] = this.parent[node];
    this.meta[2]++;
    this.parent[node] = this.child1[node] = this.child2[node] = NULL;
    this.height[node] = 0;
    this.data[node] = NULL;
    return node;
  }

  private release(node: number): void {
    this.height[node] = -1;
    this.parent[node] = this.meta[1];
    this.meta[1] = node;
    this.meta[2]--;
  }

  isLeaf(node: number): boolean { return this.child1[node] === NULL; }

  createProxy(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, data: number): number {
    const needed = this.root === NULL ? 1 : 2;
    if (this.nodeCount + needed > this.capacity) fail('physics: broad-phase tree is full; raise maxColliders');
    const leaf = this.claim(), i = 6 * leaf;
    this.box[i] = x0; this.box[i + 1] = y0; this.box[i + 2] = z0;
    this.box[i + 3] = x1; this.box[i + 4] = y1; this.box[i + 5] = z1;
    this.data[leaf] = data;
    this.attach(leaf);
    this.meta[3]++;
    return leaf;
  }

  destroyProxy(leaf: number): void {
    this.detach(leaf);
    this.release(leaf);
    this.meta[3]--;
  }

  moveProxy(leaf: number, bounds: ArrayLike<number>): void {
    this.detach(leaf);
    for (let k = 0; k < 6; k++) this.box[6 * leaf + k] = bounds[k];
    this.attach(leaf);
  }

  // The boxes below come in arrays, not as six arguments: a call V8 does not inline boxes each fractional argument.

  /** Whether node's box holds the box q[0..6). */
  contains(node: number, q: Float64Array): boolean {
    const i = 6 * node, b = this.box;
    return q[0] >= b[i] && q[1] >= b[i + 1] && q[2] >= b[i + 2] &&
      q[3] <= b[i + 3] && q[4] <= b[i + 4] && q[5] <= b[i + 5];
  }

  /** Appends to out, from `start` on, the leaves whose boxes overlap the box q[qo..qo+6); returns the new end. */
  query(q: Float64Array, qo: number, out: Int32Array, start: number): number {
    if (this.root === NULL) return start;
    const x0 = q[qo], y0 = q[qo + 1], z0 = q[qo + 2], x1 = q[qo + 3], y1 = q[qo + 4], z1 = q[qo + 5];
    let pending = 1, end = start;
    this.stack[0] = this.root;
    while (pending && end < out.length) {
      const node = this.stack[--pending], i = node * 6;
      if (x1 < this.box[i] || y1 < this.box[i + 1] || z1 < this.box[i + 2] ||
          x0 > this.box[i + 3] || y0 > this.box[i + 4] || z0 > this.box[i + 5]) continue;
      if (this.isLeaf(node)) out[end++] = node;
      else {
        this.stack[pending++] = this.child1[node];
        this.stack[pending++] = this.child2[node];
      }
    }
    return end;
  }

  private swapLink(owner: number, old: number, replacement: number): void {
    this.parent[replacement] = owner;
    if (owner === NULL) this.root = replacement;
    else if (this.child1[owner] === old) this.child1[owner] = replacement;
    else this.child2[owner] = replacement;
  }

  private attach(leaf: number): void {
    if (this.root === NULL) { this.swapLink(NULL, NULL, leaf); return; }
    let peer = this.root;
    while (!this.isLeaf(peer)) {
      const a = this.child1[peer], b = this.child2[peer], box = this.box;
      // Minimise the extra span along the three axes. Equal costs descend into the shallower branch, including for
      // coincident colliders. Summed here, not in a function: a returned fraction is boxed when V8 does not inline.
      let ga = 0, gb = 0;
      for (let axis = 0; axis < 3; axis++) {
        const na = 6 * a + axis, l = 6 * leaf + axis;
        ga += Math.max(0, box[na] - box[l]) + Math.max(0, box[l + 3] - box[na + 3]);
      }
      for (let axis = 0; axis < 3; axis++) {
        const nb = 6 * b + axis, l = 6 * leaf + axis;
        gb += Math.max(0, box[nb] - box[l]) + Math.max(0, box[l + 3] - box[nb + 3]);
      }
      const delta = ga - gb;
      peer = delta < 0 || (delta === 0 && this.height[a] <= this.height[b]) ? a : b;
    }
    const fork = this.claim();
    this.swapLink(this.parent[peer], peer, fork);
    this.parent[leaf] = this.parent[peer] = fork;
    this.child1[fork] = peer;
    this.child2[fork] = leaf;
    this.refit(fork);
  }

  private detach(leaf: number): void {
    const fork = this.parent[leaf];
    if (fork === NULL) { this.root = NULL; return; }
    const peer = this.child1[fork] === leaf ? this.child2[fork] : this.child1[fork];
    const owner = this.parent[fork];
    this.swapLink(owner, fork, peer);
    this.parent[leaf] = NULL;
    this.release(fork);
    this.refit(owner);
  }

  private measure(node: number): void {
    const a = this.child1[node], b = this.child2[node];
    this.height[node] = 1 + Math.max(this.height[a], this.height[b]);
    for (let k = 0; k < 3; k++) {
      this.box[6 * node + k] = Math.min(this.box[6 * a + k], this.box[6 * b + k]);
      this.box[6 * node + k + 3] = Math.max(this.box[6 * a + k + 3], this.box[6 * b + k + 3]);
    }
  }

  private refit(node: number): void {
    while (node !== NULL) {
      const a = this.child1[node], b = this.child2[node];
      if (Math.abs(this.height[a] - this.height[b]) > 1) {
        // Keep this root in place. Exchange the shallow subtree with the
        // deepest grandchild so neither side can differ by two levels.
        const tall = this.height[a] > this.height[b] ? a : b;
        const short = tall === a ? b : a;
        const u = this.child1[tall], v = this.child2[tall];
        const deep = this.height[u] >= this.height[v] ? u : v;
        this.swapLink(tall, deep, short);
        this.swapLink(node, short, deep);
        this.measure(tall);
      }
      this.measure(node);
      node = this.parent[node];
    }
  }

  /** Checks structural invariants; returns an error message or null (tests). */
  validate(): string | null {
    const root = this.meta[0];
    if (root === NULL) return this.meta[3] === 0 ? null : 'leaf count without root';
    if (this.parent[root] !== NULL) return 'root has a parent';
    let leaves = 0, nodes = 0;
    const st: number[] = [root];
    const b = this.box;
    while (st.length) {
      const n = st.pop()!;
      nodes++;
      if (this.height[n] < 0) return `node ${n} is free but reachable`;
      if (this.child1[n] === NULL) { if (this.height[n] !== 0) return `leaf ${n} height ${this.height[n]}`; leaves++; continue; }
      const c1 = this.child1[n], c2 = this.child2[n];
      if (this.parent[c1] !== n || this.parent[c2] !== n) return `bad parent link at ${n}`;
      if (this.height[n] !== 1 + Math.max(this.height[c1], this.height[c2])) return `bad height at ${n}`;
      if (Math.abs(this.height[c1] - this.height[c2]) > 1) return `unbalanced at ${n}`;
      for (const c of [c1, c2]) {
        for (let k = 0; k < 3; k++) {
          if (b[6 * c + k] < b[6 * n + k] || b[6 * c + 3 + k] > b[6 * n + 3 + k]) return `child box escapes parent at ${n}`;
        }
        st.push(c);
      }
    }
    if (leaves !== this.meta[3]) return `leaf count ${leaves} ≠ ${this.meta[3]}`;
    if (nodes !== this.meta[2]) return `node count ${nodes} ≠ ${this.meta[2]}`;
    return null;
  }
}

/** Open-addressing map from an ordered pair (a < b) to a contact index. */
export class PairTable {
  mask: number;
  private ka: Int32Array;
  private kb: Int32Array;
  private val: Int32Array;
  private readonly reg: StateRegistry;

  constructor(reg: StateRegistry, maxPairs: number) {
    this.reg = reg;
    const cap = PairTable.slots(maxPairs);
    this.mask = cap - 1;
    this.ka = reg.i32(cap, -1);
    this.kb = reg.i32(cap, -1);
    this.val = reg.i32(cap, -1);
  }

  /** Table size for a pair capacity: a power of two at least twice as large. */
  static slots(maxPairs: number): number {
    let cap = 16;
    // Restore measures the table before trusting the header. A signed shift could wrap to zero and never finish.
    while (cap < maxPairs * 2) cap *= 2;
    return cap;
  }

  /** Registered bytes of the table for a pair capacity (three arrays of slots(maxPairs) entries). */
  static bytesAt(maxPairs: number): number { return 3 * 4 * PairTable.slots(maxPairs); }

  /**
   * Re-creates the table for a new pair capacity. With `rehash` the entries
   * are re-inserted (growth); without, the table is only resized because a
   * snapshot is about to overwrite it.
   */
  resize(maxPairs: number, rehash: boolean): void {
    const cap = PairTable.slots(maxPairs);
    if (cap === this.mask + 1) return;
    const oa = this.ka, ob = this.kb, ov = this.val;
    const n = oa.length;
    // Keep the old contents aside, then size the registered arrays.
    const ca = rehash ? oa.slice() : null, cb = rehash ? ob.slice() : null, cv = rehash ? ov.slice() : null;
    this.ka = this.reg.resize(oa, cap, -1); this.ka.fill(-1);
    this.kb = this.reg.resize(ob, cap, -1); this.kb.fill(-1);
    this.val = this.reg.resize(ov, cap, -1); this.val.fill(-1);
    this.mask = cap - 1;
    if (ca !== null && cb !== null && cv !== null) for (let i = 0; i < n; i++) if (ca[i] !== -1) this.insert(ca[i], cb[i], cv[i]);
  }

  private slot(a: number, b: number): number {
    let h = Math.imul(a, 0x9e3779b1) ^ Math.imul(b + 0x7f4a7c15, 0x85ebca77);
    h ^= h >>> 15;
    h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 12;
    return h & this.mask;
  }

  find(a: number, b: number): number {
    let i = this.slot(a, b);
    const ka = this.ka, kb = this.kb, mask = this.mask;
    for (;;) {
      const x = ka[i];
      if (x === -1) return -1;
      if (x === a && kb[i] === b) return this.val[i];
      i = (i + 1) & mask;
    }
  }

  insert(a: number, b: number, v: number): void {
    let i = this.slot(a, b);
    const ka = this.ka, mask = this.mask;
    while (ka[i] !== -1) i = (i + 1) & mask;
    ka[i] = a; this.kb[i] = b; this.val[i] = v;
  }

  /** Backward-shift deletion keeps probe chains intact without tombstones. */
  remove(a: number, b: number): void {
    const ka = this.ka, kb = this.kb, val = this.val, mask = this.mask;
    let i = this.slot(a, b);
    for (;;) {
      const x = ka[i];
      if (x === -1) return;
      if (x === a && kb[i] === b) break;
      i = (i + 1) & mask;
    }
    let j = i;
    for (;;) {
      j = (j + 1) & mask;
      if (ka[j] === -1) break;
      const home = this.slot(ka[j], kb[j]);
      // Move j into the hole at i when its home is not cyclically in (i, j].
      const inRange = i <= j ? home > i && home <= j : home > i || home <= j;
      if (!inRange) {
        ka[i] = ka[j]; kb[i] = kb[j]; val[i] = val[j];
        i = j;
      }
    }
    ka[i] = -1; kb[i] = -1; val[i] = -1;
  }
}
