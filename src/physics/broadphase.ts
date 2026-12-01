// Dynamic AABB tree (bounding-volume hierarchy of fat leaf boxes): most
// steps need no update, surface-area insertion cost, AVL rotations to keep
// the height logarithmic. All nodes live in registered typed arrays, so a
// snapshot restores the exact tree and therefore the exact pair order.
//
// The tree matches Box2D v2.4.1's b2DynamicTree (b2_dynamic_tree.cpp), in 3D
// with surface area in place of perimeter. MIT License, Copyright (c) 2019
// Erin Catto; full notice in THIRD_PARTY_NOTICES.md.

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

  private allocNode(): number {
    const n = this.meta[1];
    if (n === NULL) fail('physics: broad-phase tree is full; raise maxColliders');
    this.meta[1] = this.parent[n];
    this.parent[n] = NULL; this.child1[n] = NULL; this.child2[n] = NULL; this.height[n] = 0; this.data[n] = NULL;
    this.meta[2]++;
    return n;
  }

  private freeNode(n: number): void {
    this.parent[n] = this.meta[1];
    this.height[n] = -1;
    this.meta[1] = n;
    this.meta[2]--;
  }

  isLeaf(n: number): boolean { return this.child1[n] === NULL; }

  createProxy(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, data: number): number {
    const n = this.allocNode();
    const b = this.box, o = 6 * n;
    b[o] = x0; b[o + 1] = y0; b[o + 2] = z0; b[o + 3] = x1; b[o + 4] = y1; b[o + 5] = z1;
    this.data[n] = data;
    this.height[n] = 0;
    this.insertLeaf(n);
    this.meta[3]++;
    return n;
  }

  destroyProxy(n: number): void {
    this.removeLeaf(n);
    this.freeNode(n);
    this.meta[3]--;
  }

  /** Replaces a leaf's box (call when the tight box left the fat one). */
  moveProxy(n: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
    this.removeLeaf(n);
    const b = this.box, o = 6 * n;
    b[o] = x0; b[o + 1] = y0; b[o + 2] = z0; b[o + 3] = x1; b[o + 4] = y1; b[o + 5] = z1;
    this.insertLeaf(n);
  }

  /** Fat box contains [x0..x1]? */
  contains(n: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean {
    const b = this.box, o = 6 * n;
    return b[o] <= x0 && b[o + 1] <= y0 && b[o + 2] <= z0 && b[o + 3] >= x1 && b[o + 4] >= y1 && b[o + 5] >= z1;
  }

  /**
   * Leaves overlapping the box, written to out[start..]; returns the new end.
   * Stops at out.length.
   */
  query(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: Int32Array, start: number): number {
    let w = start;
    const root = this.meta[0];
    if (root === NULL) return w;
    const b = this.box, st = this.stack, c1 = this.child1, c2 = this.child2;
    let sp = 0;
    st[sp++] = root;
    const max = out.length;
    while (sp > 0) {
      const n = st[--sp];
      const o = 6 * n;
      if (b[o] > x1 || b[o + 3] < x0 || b[o + 1] > y1 || b[o + 4] < y0 || b[o + 2] > z1 || b[o + 5] < z0) continue;
      const a = c1[n];
      if (a === NULL) {
        if (w < max) out[w++] = n;
      } else if (sp + 2 <= st.length) {
        st[sp++] = a;
        st[sp++] = c2[n];
      }
    }
    return w;
  }

  private insertLeaf(leaf: number): void {
    const root = this.meta[0];
    if (root === NULL) { this.root = leaf; this.parent[leaf] = NULL; return; }
    const b = this.box, lo = 6 * leaf;
    const lx0 = b[lo], ly0 = b[lo + 1], lz0 = b[lo + 2], lx1 = b[lo + 3], ly1 = b[lo + 4], lz1 = b[lo + 5];
    let index = root;
    while (this.child1[index] !== NULL) {
      const c1 = this.child1[index], c2 = this.child2[index];
      const o = 6 * index;
      const area = surface(b[o], b[o + 1], b[o + 2], b[o + 3], b[o + 4], b[o + 5]);
      const combined = surface(Math.min(b[o], lx0), Math.min(b[o + 1], ly0), Math.min(b[o + 2], lz0),
        Math.max(b[o + 3], lx1), Math.max(b[o + 4], ly1), Math.max(b[o + 5], lz1));
      const cost = 2 * combined;
      const inherit = 2 * (combined - area);
      const cost1 = this.descendCost(c1, lx0, ly0, lz0, lx1, ly1, lz1) + inherit;
      const cost2 = this.descendCost(c2, lx0, ly0, lz0, lx1, ly1, lz1) + inherit;
      if (cost < cost1 && cost < cost2) break;
      index = cost1 < cost2 ? c1 : c2;
    }
    const sibling = index;
    const oldParent = this.parent[sibling];
    const np = this.allocNode();
    this.parent[np] = oldParent;
    const so = 6 * sibling, po = 6 * np;
    b[po] = Math.min(b[so], lx0); b[po + 1] = Math.min(b[so + 1], ly0); b[po + 2] = Math.min(b[so + 2], lz0);
    b[po + 3] = Math.max(b[so + 3], lx1); b[po + 4] = Math.max(b[so + 4], ly1); b[po + 5] = Math.max(b[so + 5], lz1);
    this.height[np] = this.height[sibling] + 1;
    if (oldParent !== NULL) {
      if (this.child1[oldParent] === sibling) this.child1[oldParent] = np;
      else this.child2[oldParent] = np;
    } else {
      this.root = np;
    }
    this.child1[np] = sibling; this.child2[np] = leaf;
    this.parent[sibling] = np; this.parent[leaf] = np;
    this.refitUp(this.parent[leaf]);
  }

  private descendCost(c: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number {
    const b = this.box, o = 6 * c;
    const s = surface(Math.min(b[o], x0), Math.min(b[o + 1], y0), Math.min(b[o + 2], z0),
      Math.max(b[o + 3], x1), Math.max(b[o + 4], y1), Math.max(b[o + 5], z1));
    if (this.child1[c] === NULL) return s;
    return s - surface(b[o], b[o + 1], b[o + 2], b[o + 3], b[o + 4], b[o + 5]);
  }

  private removeLeaf(leaf: number): void {
    if (leaf === this.meta[0]) { this.root = NULL; return; }
    const p = this.parent[leaf];
    const g = this.parent[p];
    const sibling = this.child1[p] === leaf ? this.child2[p] : this.child1[p];
    if (g !== NULL) {
      if (this.child1[g] === p) this.child1[g] = sibling; else this.child2[g] = sibling;
      this.parent[sibling] = g;
      this.freeNode(p);
      this.refitUp(g);
    } else {
      this.root = sibling;
      this.parent[sibling] = NULL;
      this.freeNode(p);
    }
  }

  private refitUp(index: number): void {
    const b = this.box;
    while (index !== NULL) {
      index = this.balance(index);
      const c1 = this.child1[index], c2 = this.child2[index];
      this.height[index] = 1 + Math.max(this.height[c1], this.height[c2]);
      const o = 6 * index, o1 = 6 * c1, o2 = 6 * c2;
      b[o] = Math.min(b[o1], b[o2]); b[o + 1] = Math.min(b[o1 + 1], b[o2 + 1]); b[o + 2] = Math.min(b[o1 + 2], b[o2 + 2]);
      b[o + 3] = Math.max(b[o1 + 3], b[o2 + 3]); b[o + 4] = Math.max(b[o1 + 4], b[o2 + 4]); b[o + 5] = Math.max(b[o1 + 5], b[o2 + 5]);
      index = this.parent[index];
    }
  }

  private combine(n: number, a: number, c: number): void {
    const b = this.box, o = 6 * n, oa = 6 * a, oc = 6 * c;
    b[o] = Math.min(b[oa], b[oc]); b[o + 1] = Math.min(b[oa + 1], b[oc + 1]); b[o + 2] = Math.min(b[oa + 2], b[oc + 2]);
    b[o + 3] = Math.max(b[oa + 3], b[oc + 3]); b[o + 4] = Math.max(b[oa + 4], b[oc + 4]); b[o + 5] = Math.max(b[oa + 5], b[oc + 5]);
  }

  /** AVL rotation at node iA; returns the new subtree root. */
  private balance(iA: number): number {
    const H = this.height, P = this.parent, C1 = this.child1, C2 = this.child2;
    if (C1[iA] === NULL || H[iA] < 2) return iA;
    const iB = C1[iA], iC = C2[iA];
    const bal = H[iC] - H[iB];
    if (bal > 1) {
      const iF = C1[iC], iG = C2[iC];
      C1[iC] = iA; P[iC] = P[iA]; P[iA] = iC;
      const pc = P[iC];
      if (pc !== NULL) { if (C1[pc] === iA) C1[pc] = iC; else C2[pc] = iC; } else this.root = iC;
      if (H[iF] > H[iG]) {
        C2[iC] = iF; C2[iA] = iG; P[iG] = iA;
        this.combine(iA, iB, iG); this.combine(iC, iA, iF);
        H[iA] = 1 + Math.max(H[iB], H[iG]); H[iC] = 1 + Math.max(H[iA], H[iF]);
      } else {
        C2[iC] = iG; C2[iA] = iF; P[iF] = iA;
        this.combine(iA, iB, iF); this.combine(iC, iA, iG);
        H[iA] = 1 + Math.max(H[iB], H[iF]); H[iC] = 1 + Math.max(H[iA], H[iG]);
      }
      return iC;
    }
    if (bal < -1) {
      const iD = C1[iB], iE = C2[iB];
      C1[iB] = iA; P[iB] = P[iA]; P[iA] = iB;
      const pb = P[iB];
      if (pb !== NULL) { if (C1[pb] === iA) C1[pb] = iB; else C2[pb] = iB; } else this.root = iB;
      if (H[iD] > H[iE]) {
        C2[iB] = iD; C1[iA] = iE; P[iE] = iA;
        this.combine(iA, iC, iE); this.combine(iB, iA, iD);
        H[iA] = 1 + Math.max(H[iC], H[iE]); H[iB] = 1 + Math.max(H[iA], H[iD]);
      } else {
        C2[iB] = iE; C1[iA] = iD; P[iD] = iA;
        this.combine(iA, iC, iD); this.combine(iB, iA, iE);
        H[iA] = 1 + Math.max(H[iC], H[iD]); H[iB] = 1 + Math.max(H[iA], H[iE]);
      }
      return iB;
    }
    return iA;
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

function surface(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number {
  const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
  return dx * dy + dy * dz + dz * dx;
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
    while (cap < maxPairs * 2) cap <<= 1;
    return cap;
  }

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
