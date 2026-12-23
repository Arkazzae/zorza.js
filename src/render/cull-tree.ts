// Bounding volume hierarchies for the CPU frustum tests of a large scene, loaded only when a scene's counts choose them
// (static-merge.ts CULL_HIERARCHY). Both give exactly the list the flat loop gives, in the flat loop's order, so masks,
// near-first order, blend order, batching and prerecorded bundles are those of the flat loop:
//
//   ChunkTree       static chunks (static-world.ts cullChunks), a tree over their boxes;
//   InstanceGroups  stationary instances of a dynamic set (WebGL 2's statics), a tree over their cull spheres.
//
// Why the answers are equal and not merely close: a node holds the union of what is below it and is tested with the flat
// loop's own expression in the flat loop's order. IEEE 754 addition and multiplication by a constant are monotone under
// rounding (IEEE 754-2019 §4.3), so a node that fails a plane has no member that passes it, and a node whose farthest
// corner passes has no member that fails. What that argument does not cover (an empty or non-finite box, a non-finite
// pose) stays outside the tree and is tested alone with the flat expression.
//
// A list is written in index order by marking bits and reading them back, so a mostly hidden scene costs its visible
// nodes plus one word per 32 entries. Nothing allocates after a build; builds happen at scene load and at scene edits.

import { pushDraw } from './draw-list.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { TRANSFORM_FLOATS } from './instance-layout.ts';
import type { GeometryTable } from './meshes.ts';
import { SIGN_F, SIGN_HI, SIGN_I } from './sign-bits.ts';

/** Entries per leaf: chunks, whose test is the node test, and instances, whose test is cheaper than a node visit. */
const CHUNK_LEAF = 8;
const GROUP_LEAF = 16;
/** A tree is rebuilt when its summed node area passes this multiple of the area it was built with. */
const AREA_LIMIT = 2;
/** Or when more than this share of its entries stands outside it (and more than a handful). */
const LOOSE_SHARE = 8;
const LOOSE_FLOOR = 32;
const ALL_PLANES = 31;
/**
 * A view keeping more than this share of the grouped instances is culled flat: a kept one costs the groups more than
 * the flat loop's, which reads its items in order (bench/culling: the two meet at about a third).
 */
const GROUP_SHARE = 0.25;
/** Node and plane-mask pairs: a median-split tree is at most 32 deep, with one sibling waiting per level. */
const STACK = 128;

const signF = SIGN_F, signI = SIGN_I, HI = SIGN_HI;

/** A binary tree in preorder: node n's left child is n + 1, its right child right[n], and its entries [first, end). */
interface Nodes {
  count: number;
  readonly box: Float32Array;
  readonly first: Int32Array;
  readonly end: Int32Array;
  readonly right: Int32Array;
  readonly parent: Int32Array;
}

/** Reorders ids[lo, hi) so that the entry at k has the k-th smallest key (quickselect, Hoare 1961). */
function select(ids: Int32Array, keys: Float64Array, lo: number, hi: number, k: number): void {
  let a = lo, b = hi - 1;
  while (b > a) {
    const pivot = keys[ids[(a + b) >> 1]];
    let i = a, j = b;
    while (i <= j) {
      while (keys[ids[i]] < pivot) i++;
      while (keys[ids[j]] > pivot) j--;
      if (i <= j) { const t = ids[i]; ids[i] = ids[j]; ids[j] = t; i++; j--; }
    }
    if (k <= j) b = j; else if (k >= i) a = i; else return;
  }
}

/**
 * A median-split tree over ids[0, n), whose boxes are boxes[id * stride ..] (min xyz, max xyz; stride 3: points, min and
 * max alike). Reorders ids so that every node's entries are contiguous. `keys` is scratch of one double per id value.
 */
function buildNodes(ids: Int32Array, n: number, boxes: Float32Array, stride: 3 | 6, leaf: number, keys: Float64Array): Nodes {
  const max = Math.max(1, 2 * Math.ceil(n / Math.max(1, leaf >> 1)));
  const nodes: Nodes = {
    count: 0, box: new Float32Array(max * 6), first: new Int32Array(max), end: new Int32Array(max), right: new Int32Array(max), parent: new Int32Array(max),
  };
  const hiAt = stride - 3;
  const centres = [new Float64Array(keys.length), new Float64Array(keys.length), new Float64Array(keys.length)];
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    for (let k = 0; k < 3; k++) centres[k][id] = boxes[id * stride + k] + boxes[id * stride + hiAt + k];
  }
  const split = (lo: number, hi: number, parent: number): void => {
    const node = nodes.count++, o = node * 6;
    nodes.first[node] = lo; nodes.end[node] = hi; nodes.parent[node] = parent; nodes.right[node] = -1;
    let axis = 0, widest = -1;
    for (let k = 0; k < 3; k++) {
      let min = Infinity, top = -Infinity, cmin = Infinity, cmax = -Infinity;
      for (let i = lo; i < hi; i++) {
        const id = ids[i], a = boxes[id * stride + k], b = boxes[id * stride + hiAt + k], c = centres[k][id];
        if (a < min) min = a;
        if (b > top) top = b;
        if (c < cmin) cmin = c;
        if (c > cmax) cmax = c;
      }
      nodes.box[o + k] = min; nodes.box[o + 3 + k] = top;
      if (cmax - cmin > widest) { widest = cmax - cmin; axis = k; }
    }
    if (hi - lo <= leaf) return;
    const mid = (lo + hi) >> 1;
    select(ids, centres[axis], lo, hi, mid);
    split(lo, mid, node);
    nodes.right[node] = nodes.count;
    split(mid, hi, node);
  };
  if (n > 0) split(0, n, -1);
  return nodes;
}

/** Half the surface area of node n's box, 0 for an empty one. */
function halfArea(box: Float32Array, n: number): number {
  const o = n * 6, x = box[o + 3] - box[o], y = box[o + 4] - box[o + 1], z = box[o + 5] - box[o + 2];
  return x >= 0 && y >= 0 && z >= 0 ? x * y + y * z + z * x : 0;
}

/** True for a box that is not empty and has six finite numbers: only such a box goes into a tree. */
function solid(b: Float32Array, c: number): boolean {
  const o = c * 6;
  for (let k = 0; k < 3; k++) {
    if (!(Number.isFinite(b[o + k]) && Number.isFinite(b[o + 3 + k]) && b[o + k] <= b[o + 3 + k])) return false;
  }
  return true;
}

/** Writes the set bits of bits[0, words) to out, ascending, and returns their count. */
function collect(bits: Uint32Array, words: number, out: Int32Array): number {
  let n = 0;
  for (let w = 0; w < words; w++) {
    let word = bits[w] | 0;
    while (word !== 0) {
      const low = word & -word;
      out[n++] = (w << 5) + 31 - Math.clz32(low);
      word ^= low;
    }
  }
  return n;
}

export class ChunkTree {
  private count = 0;
  private ids = new Int32Array(0);
  private nodes: Nodes = buildNodes(new Int32Array(0), 0, new Float32Array(0), 6, CHUNK_LEAF, new Float64Array(0));
  /** Per chunk: its leaf, or -1 when it is tested alone. */
  private leafOf = new Int32Array(0);
  /** Per chunk: 1 when it is in `loose`. */
  private isLoose = new Uint8Array(0);
  private loose = new Int32Array(0);
  private looseCount = 0;
  /** Loose chunks a rebuild would take into the tree. */
  private waiting = 0;
  private area = 0;
  private builtArea = 0;
  private bits = new Uint32Array(0);
  private readonly stack = new Int32Array(STACK);
  /** Builds since the tree was made (tests read it). */
  rebuilds = 0;

  constructor(boxes: Float32Array, count: number) {
    this.build(boxes, count);
  }

  private build(boxes: Float32Array, count: number): void {
    this.count = count;
    this.ids = new Int32Array(count);
    this.leafOf = new Int32Array(count).fill(-1);
    this.isLoose = new Uint8Array(count);
    this.loose = new Int32Array(count);
    this.looseCount = 0;
    this.waiting = 0;
    this.bits = new Uint32Array((count + 31) >> 5);
    let n = 0;
    for (let c = 0; c < count; c++) {
      if (solid(boxes, c)) this.ids[n++] = c; else this.addLoose(c);
    }
    this.nodes = buildNodes(this.ids, n, boxes, 6, CHUNK_LEAF, new Float64Array(count));
    let area = 0;
    for (let node = 0; node < this.nodes.count; node++) {
      area += halfArea(this.nodes.box, node);
      if (this.nodes.right[node] >= 0) continue;
      for (let i = this.nodes.first[node]; i < this.nodes.end[node]; i++) this.leafOf[this.ids[i]] = node;
    }
    this.area = this.builtArea = area;
    this.rebuilds++;
  }

  private addLoose(c: number): void {
    this.isLoose[c] = 1;
    this.loose[this.looseCount++] = c;
  }

  /** Fits node's box to its entries (a leaf) or children again; true when it changed. */
  private fit(boxes: Float32Array, node: number): boolean {
    const t = this.nodes, box = t.box, o = node * 6, right = t.right[node];
    const before = halfArea(box, node);
    let changed = false;
    for (let k = 0; k < 6; k++) {
      const max = k >= 3;
      let v = max ? -Infinity : Infinity;
      if (right < 0) {
        for (let i = t.first[node]; i < t.end[node]; i++) {
          const c = this.ids[i];
          if (c >= 0) v = max ? Math.max(v, boxes[c * 6 + k]) : Math.min(v, boxes[c * 6 + k]);
        }
      } else {
        const a = box[(node + 1) * 6 + k], b = box[right * 6 + k];
        v = max ? Math.max(a, b) : Math.min(a, b);
      }
      if (box[o + k] !== v) { box[o + k] = v; changed = true; }
    }
    if (changed) this.area += halfArea(box, node) - before;
    return changed;
  }

  /**
   * Takes a scene edit's chunks: `touched` had their boxes written, and chunks from the old count up to `count` are new
   * (they are tested alone until the next build). Refits the touched leaves and their ancestors, and builds the whole
   * tree again when too much stands outside it or its boxes have grown too loose. Not for use in a steady frame.
   */
  update(boxes: Float32Array, count: number, touched: ArrayLike<number>): void {
    if (count > this.count) {
      const leafOf = new Int32Array(count).fill(-1), isLoose = new Uint8Array(count), loose = new Int32Array(count);
      leafOf.set(this.leafOf); isLoose.set(this.isLoose); loose.set(this.loose);
      const old = this.count;
      this.leafOf = leafOf; this.isLoose = isLoose; this.loose = loose;
      this.bits = new Uint32Array((count + 31) >> 5);
      this.count = count;
      for (let c = old; c < count; c++) { this.addLoose(c); if (solid(boxes, c)) this.waiting++; }
    }
    for (let i = 0; i < touched.length; i++) {
      const c = touched[i], leaf = this.leafOf[c];
      if (leaf < 0) continue;
      if (!solid(boxes, c)) {
        // An emptied chunk leaves the tree: the flat expression decides it, as in the flat loop.
        for (let k = this.nodes.first[leaf]; k < this.nodes.end[leaf]; k++) if (this.ids[k] === c) this.ids[k] = -1;
        this.leafOf[c] = -1;
        this.addLoose(c);
      }
      for (let node = leaf; node >= 0 && this.fit(boxes, node); node = this.nodes.parent[node]);
    }
    let waiting = 0;
    for (let i = 0; i < this.looseCount; i++) if (solid(boxes, this.loose[i])) waiting++;
    this.waiting = waiting;
    if (this.waiting > Math.max(LOOSE_FLOOR, this.count / LOOSE_SHARE) || this.area > this.builtArea * AREA_LIMIT) this.build(boxes, this.count);
  }

  /** cullChunks (static-world.ts) through the tree: the same indices in the same order. Allocation-free. */
  cull(boxes: Float32Array, planes: Float32Array, out: Int32Array, order: Int32Array | null): number {
    const bits = this.bits, words = bits.length, t = this.nodes, box = t.box, ids = this.ids, stack = this.stack;
    bits.fill(0);
    let top = 0;
    if (t.count > 0) { stack[0] = 0; stack[1] = ALL_PLANES; top = 2; }
    while (top > 0) {
      let mask = stack[--top];
      const node = stack[--top], o = node * 6;
      let out_ = false;
      for (let p = 0; p < 5; p++) {
        if ((mask & (1 << p)) === 0) continue;
        const q = p * 4, a = planes[q], b = planes[q + 1], c = planes[q + 2], d = planes[q + 3];
        if (a * box[o + (a >= 0 ? 3 : 0)] + b * box[o + (b >= 0 ? 4 : 1)] + c * box[o + (c >= 0 ? 5 : 2)] + d < 0) { out_ = true; break; }
        // The opposite corner passes: every box below passes this plane.
        if (a * box[o + (a >= 0 ? 0 : 3)] + b * box[o + (b >= 0 ? 1 : 4)] + c * box[o + (c >= 0 ? 2 : 5)] + d > 0) mask &= ~(1 << p);
      }
      if (out_) continue;
      const right = t.right[node];
      if (mask === 0) {
        for (let i = t.first[node], end = t.end[node]; i < end; i++) {
          const c = ids[i];
          if (c >= 0) bits[c >> 5] |= 1 << (c & 31);
        }
      } else if (right < 0) {
        for (let i = t.first[node], end = t.end[node]; i < end; i++) {
          const c = ids[i];
          if (c >= 0 && this.visible(boxes, planes, c, mask)) bits[c >> 5] |= 1 << (c & 31);
        }
      } else {
        stack[top++] = right; stack[top++] = mask;
        stack[top++] = node + 1; stack[top++] = mask;
      }
    }
    const loose = this.loose;
    for (let i = 0; i < this.looseCount; i++) {
      const c = loose[i];
      if (this.visible(boxes, planes, c, ALL_PLANES)) bits[c >> 5] |= 1 << (c & 31);
    }
    if (order === null) return collect(bits, words, out);
    let n = 0;
    for (let i = 0; i < this.count; i++) {
      const c = order[i];
      if ((bits[c >> 5] & (1 << (c & 31))) !== 0) out[n++] = c;
    }
    return n;
  }

  /** The flat loop's test of chunk c against the planes of `mask`. */
  private visible(boxes: Float32Array, planes: Float32Array, c: number, mask: number): boolean {
    const o = c * 6;
    for (let p = 0; p < 5; p++) {
      if ((mask & (1 << p)) === 0) continue;
      const q = p * 4, a = planes[q], b = planes[q + 1], cc = planes[q + 2];
      if (a * boxes[o + (a >= 0 ? 3 : 0)] + b * boxes[o + (b >= 0 ? 4 : 1)] + cc * boxes[o + (cc >= 0 ? 5 : 2)] + planes[q + 3] < 0) return false;
    }
    return true;
  }
}

/**
 * Stationary instances of a dynamic set, in a tree over their cull spheres. An instance is stationary when the renderer
 * spawned it as a static (DynamicSet.staticSlot) and it was visible at the build. One that changes (moved, rescaled,
 * hidden, removed, given another material) leaves the tree for good and is tested alone, like every instance the tree
 * never held. When those outgrow their share, the next cull builds the tree again.
 */
export class InstanceGroups {
  /** Per slot: 1 while the tree holds it. */
  private grouped = new Uint8Array(0);
  /** Per slot: where it stands in ids. */
  private at = new Int32Array(0);
  /** Per slot the pose and radius the tree was built with (x, y, z, r). */
  private built = new Float64Array(0);
  /** Per slot: its opaque and mask items at the build, for the culled count. */
  private solidOf = new Uint16Array(0);
  private ids = new Int32Array(0);
  private nodes!: Nodes;
  /** Per node: the largest and the smallest radius below it. */
  private rmax = new Float64Array(0);
  private rmin = new Float64Array(0);
  /** The set's DynamicSet.staticSlot, as it was at the build or the last growth. */
  private staticSlot: Uint8Array = new Uint8Array(0);
  /** Slots tested alone, and how many slots the list has seen. */
  private loose = new Int32Array(0);
  private looseCount = 0;
  private seen = 1;
  /** Statics among the loose slots: what a rebuild would take in. */
  private waiting = 0;
  /** Slots in the tree, and their solid items. */
  members = 0;
  /** The largest share of the members a view may keep and still be culled through the groups (tests set 1). */
  share = GROUP_SHARE;
  private memberItems = 0;
  private bits = new Uint32Array(0);
  private readonly stack = new Int32Array(STACK);
  private readonly planes = new Float64Array(20);
  rebuilds = 0;

  constructor(set: DynamicSet) {
    this.build(set);
  }

  private build(set: DynamicSet): void {
    const cap = set.capacity, tr = set.transforms;
    this.staticSlot = set.staticSlot;
    this.grouped = new Uint8Array(cap);
    this.at = new Int32Array(cap);
    this.built = new Float64Array(cap * 4);
    this.solidOf = new Uint16Array(cap);
    this.loose = new Int32Array(cap);
    this.looseCount = 0;
    this.waiting = 0;
    this.memberItems = 0;
    const ids = new Int32Array(set.count), points = new Float32Array(set.count * 3);
    let n = 0;
    for (let h = 1; h < set.count; h++) {
      const o = h * TRANSFORM_FLOATS, r = set.cullRadius[h] * tr[o + 3];
      if (set.staticSlot[h] !== 1 || set.visible[h] !== 1 || !(Number.isFinite(tr[o]) && Number.isFinite(tr[o + 1]) && Number.isFinite(tr[o + 2]) && Number.isFinite(r))) {
        this.loose[this.looseCount++] = h;
        continue;
      }
      ids[n++] = h;
      points[h * 3] = tr[o]; points[h * 3 + 1] = tr[o + 1]; points[h * 3 + 2] = tr[o + 2];
      this.grouped[h] = 1;
      this.built[h * 4] = tr[o]; this.built[h * 4 + 1] = tr[o + 1]; this.built[h * 4 + 2] = tr[o + 2]; this.built[h * 4 + 3] = r;
      let it = set.firstItem[h], items = 0;
      for (let s = 0, k = set.itemCount[h]; s < k; s++, it = set.itemNext[it]) if (set.itemBlend[it] === 0) items++;
      this.solidOf[h] = items;
      this.memberItems += items;
    }
    this.seen = Math.max(1, set.count);
    this.members = n;
    this.ids = ids.subarray(0, n);
    const nodes = buildNodes(this.ids, n, points, 3, GROUP_LEAF, new Float64Array(set.count));
    this.nodes = nodes;
    for (let i = 0; i < n; i++) this.at[this.ids[i]] = i;
    this.rmax = new Float64Array(nodes.count);
    this.rmin = new Float64Array(nodes.count);
    for (let node = nodes.count - 1; node >= 0; node--) {
      let lo = Infinity, hi = -Infinity;
      const right = nodes.right[node];
      if (right >= 0) {
        lo = Math.min(this.rmin[node + 1], this.rmin[right]);
        hi = Math.max(this.rmax[node + 1], this.rmax[right]);
      } else {
        for (let i = nodes.first[node]; i < nodes.end[node]; i++) {
          const r = this.built[this.ids[i] * 4 + 3];
          if (r < lo) lo = r;
          if (r > hi) hi = r;
        }
      }
      this.rmin[node] = lo; this.rmax[node] = hi;
    }
    this.bits = new Uint32Array((set.itemCapacity + 31) >> 5);
    this.rebuilds++;
  }

  /** Slot h changed in a way its built sphere does not show: it is tested alone from now on. Allocation-free. */
  drop(h: number): void {
    if (h >= this.grouped.length || this.grouped[h] === 0) return;
    this.grouped[h] = 0;
    // Still a static (moved, or its material changed): the next build takes it back.
    if (this.staticSlot[h] === 1) this.waiting++;
    this.ids[this.at[h]] = -1;
    this.members--;
    this.memberItems -= this.solidOf[h];
    this.loose[this.looseCount++] = h;
  }

  /** Drops the members among the slots about to be uploaded whose pose or radius is not what the tree holds. */
  moved(set: DynamicSet): void {
    for (let k = 0; k < set.dirtyCount; k++) this.check(set, set.dirtyList[k]);
    for (let h = set.rangeFirst; h < set.rangeEnd; h++) this.check(set, h);
  }

  private check(set: DynamicSet, h: number): void {
    if (h >= this.grouped.length || this.grouped[h] === 0) return;
    const tr = set.transforms, o = h * TRANSFORM_FLOATS, b = this.built, q = h * 4;
    if (tr[o] !== b[q] || tr[o + 1] !== b[q + 1] || tr[o + 2] !== b[q + 2] || set.cullRadius[h] * tr[o + 3] !== b[q + 3]) this.drop(h);
  }

  /**
   * Whether this view goes through the groups: they are up to date and it keeps few enough of their members to gain
   * (else the flat loop). Both give one list.
   */
  takes(set: DynamicSet, planes: Float32Array): boolean {
    return this.ready(set) && this.few(planes);
  }

  /**
   * True when the nodes these planes do not reject hold at most `share` of the members: a walk of the top levels alone,
   * a bound from above on what the view keeps.
   */
  private few(planes: Float32Array): boolean {
    const t = this.nodes, box = t.box, stack = this.stack, rmax = this.rmax;
    const limit = this.members * this.share, coarse = this.members >> 6;
    let seen = 0, top = 0;
    if (t.count > 0) { stack[0] = 0; top = 1; }
    while (top > 0) {
      const node = stack[--top], o = node * 6;
      let outside = false, inside = true;
      for (let q = 0; q < 20; q += 4) {
        const a = planes[q], b = planes[q + 1], c = planes[q + 2], d = planes[q + 3];
        if (a * box[o + (a >= 0 ? 3 : 0)] + b * box[o + (b >= 0 ? 4 : 1)] + c * box[o + (c >= 0 ? 5 : 2)] + d + rmax[node] < 0) { outside = true; break; }
        if (a * box[o + (a >= 0 ? 0 : 3)] + b * box[o + (b >= 0 ? 1 : 4)] + c * box[o + (c >= 0 ? 2 : 5)] + d < 0) inside = false;
      }
      if (outside) continue;
      const right = t.right[node], size = t.end[node] - t.first[node];
      if (inside || right < 0 || size <= coarse) {
        seen += size;
        if (seen > limit) return false;
      } else { stack[top++] = right; stack[top++] = node + 1; }
    }
    return true;
  }

  /**
   * Takes in the slots made since the last cull and builds again when the loose statics have outgrown their share.
   * False when the flat loop should cull instead: moving instances outnumber what the groups could save. Allocates only
   * after the set grew or scene edits changed its statics.
   */
  private ready(set: DynamicSet): boolean {
    if (set.capacity > this.grouped.length) this.build(set);
    else if (set.count > this.seen) {
      for (let h = this.seen; h < set.count; h++) {
        this.loose[this.looseCount++] = h;
        if (set.staticSlot[h] === 1) this.waiting++;
      }
      this.seen = set.count;
    }
    if (this.waiting > Math.max(LOOSE_FLOOR, this.members / LOOSE_SHARE)) this.build(set);
    if (this.bits.length < (set.itemCapacity + 31) >> 5) this.bits = new Uint32Array((set.itemCapacity + 31) >> 5);
    return this.looseCount <= this.members;
  }

  /**
   * Marks the list positions below `limit` of the items the flat loop would keep: of visible instances whose sphere
   * passes the planes (and, for a shadow view, that cast, inside the light's range). Returns the visible items of the
   * loose instances, for the culled count.
   */
  private mark(set: DynamicSet, planes: Float32Array, limit: number, casters: boolean, local: Float64Array | null): number {
    const t = this.nodes, box = t.box, ids = this.ids, stack = this.stack, bits = this.bits, rmax = this.rmax, rmin = this.rmin;
    const tr = set.transforms, cullR = set.cullRadius, vis = set.visible, cast = set.castShadow;
    const first = set.firstItem, counts = set.itemCount, next = set.itemNext, inst = set.itemInstance, blend = set.itemBlend, pos = set.itemPos;
    const p = this.planes;
    for (let k = 0; k < 20; k++) p[k] = planes[k];
    const ranged = local !== null, range = local!;
    bits.fill(0, 0, (limit + 31) >> 5);
    let top = 0, looseItems = 0;
    if (t.count > 0) { stack[0] = 0; stack[1] = ALL_PLANES; top = 2; }
    // Two sources of candidate slots, one loop body: the tree's leaves and accepted nodes, then the loose list.
    let i = 0, end = 0, mask = 0, l = 0;
    for (;;) {
      let h: number, test: number;
      if (i < end) {
        h = ids[i++];
        if (h < 0) continue;
        test = mask;
      } else if (top > 0) {
        mask = stack[--top];
        const node = stack[--top], o = node * 6;
        let outside = false;
        for (let k = 0; k < 5; k++) {
          if ((mask & (1 << k)) === 0) continue;
          const q = k * 4, a = p[q], b = p[q + 1], c = p[q + 2], d = p[q + 3];
          if (a * box[o + (a >= 0 ? 3 : 0)] + b * box[o + (b >= 0 ? 4 : 1)] + c * box[o + (c >= 0 ? 5 : 2)] + d + rmax[node] < 0) { outside = true; break; }
          if (a * box[o + (a >= 0 ? 0 : 3)] + b * box[o + (b >= 0 ? 1 : 4)] + c * box[o + (c >= 0 ? 2 : 5)] + d + rmin[node] > 0) mask &= ~(1 << k);
        }
        if (outside) continue;
        if (ranged) {
          const lx = range[0], ly = range[1], lz = range[2], rr = range[3] + rmax[node];
          const dx = lx < box[o] ? box[o] - lx : lx > box[o + 3] ? lx - box[o + 3] : 0;
          const dy = ly < box[o + 1] ? box[o + 1] - ly : ly > box[o + 4] ? ly - box[o + 4] : 0;
          const dz = lz < box[o + 2] ? box[o + 2] - lz : lz > box[o + 5] ? lz - box[o + 5] : 0;
          if (dx * dx + dy * dy + dz * dz > rr * rr) continue;
        }
        const right = t.right[node];
        // A shadow view with a range still tests each member's distance, so it goes down to the leaves.
        if (right < 0 || (mask === 0 && !ranged)) { i = t.first[node]; end = t.end[node]; }
        else {
          stack[top++] = right; stack[top++] = mask;
          stack[top++] = node + 1; stack[top++] = mask;
        }
        continue;
      } else if (l < this.looseCount) {
        h = this.loose[l++];
        test = ALL_PLANES;
      } else break;
      if (vis[h] === 0 || (casters && cast[h] === 0)) continue;
      const alone = this.grouped[h] === 0;
      let pass = true;
      if (test !== 0 || ranged) {
        const o = h * TRANSFORM_FLOATS, x = tr[o], y = tr[o + 1], z = tr[o + 2], rad = cullR[h] * tr[o + 3];
        // The flat loops' expression and their reading of its sign (dynamic-draws.ts, shadow-frame.ts).
        signF[0] = p[0] * x + p[1] * y + p[2] * z + p[3] + rad;
        signF[1] = p[4] * x + p[5] * y + p[6] * z + p[7] + rad;
        signF[2] = p[8] * x + p[9] * y + p[10] * z + p[11] + rad;
        signF[3] = p[12] * x + p[13] * y + p[14] * z + p[15] + rad;
        signF[4] = p[16] * x + p[17] * y + p[18] * z + p[19] + rad;
        let signs = signI[HI] | signI[2 + HI] | signI[4 + HI] | signI[6 + HI] | signI[8 + HI];
        if (ranged) {
          const dx = x - range[0], dy = y - range[1], dz = z - range[2], rr = range[3] + rad;
          signF[5] = rr * rr - (dx * dx + dy * dy + dz * dz);
          signs |= signI[10 + HI];
        }
        pass = signs >= 0;
      }
      let it = first[h];
      for (let s = 0, k = counts[h]; s < k; s++, it = next[it]) {
        const at = pos[it];
        if (inst[it] !== h || blend[it] !== 0 || at < 0 || at >= limit) continue;
        if (alone) looseItems++;
        if (pass) bits[at >> 5] |= 1 << (at & 31);
      }
    }
    return looseItems;
  }

  /**
   * Writes the marked items of segments [0, segments) to order from `base` and one instanced draw per segment to
   * set.list or `list`. Returns the end in order.
   */
  private emit(set: DynamicSet, list: DynamicSet['list'], order: Uint32Array, base: number, segments: number, geometry: GeometryTable | null): number {
    const bits = this.bits, sorted = set.sortedSolid, segEnd = set.segEnd, glass = set.glassSeg;
    let n = base, w = 0, word = segments > 0 ? bits[0] | 0 : 0, triangles = 0;
    for (let s = 0; s < segments; s++) {
      if (geometry !== null && s === glass) set.glassStart = list.count;
      const end = segEnd[s], first = n;
      for (;;) {
        while (word === 0 && (w + 1) << 5 < end) word = bits[++w] | 0;
        if (word === 0) break;
        const low = word & -word, at = (w << 5) + 31 - Math.clz32(low);
        if (at >= end) break;
        order[n++] = sorted[at];
        word ^= low;
      }
      if (n > first) {
        const it = order[first], g = set.itemGeometry[it];
        pushDraw(list, set.itemVariant[it], set.itemBindGroup[it], g, first, n - first);
        if (geometry !== null) triangles += (geometry.indexCount[g] / 3) * (n - first);
      }
    }
    if (geometry !== null) set.triangles = triangles;
    return n;
  }

  /**
   * The opaque and mask step of prepareDynamic (dynamic-draws.ts, step 3) through the tree: the same order, draws,
   * glassStart and opaqueEnd. Leaves the triangles in set.triangles and the culled items in set.culled; returns the
   * order entries written.
   */
  cullSolid(set: DynamicSet, geometry: GeometryTable, planes: Float32Array): number {
    const loose = this.mark(set, planes, set.solidCount, false, null);
    set.list.count = 0;
    const n = this.emit(set, set.list, set.drawOrder, 0, set.segCount, geometry);
    set.opaqueEnd = set.list.count;
    if (set.glassSeg >= set.segCount) set.glassStart = set.list.count;
    set.culled = this.memberItems + loose - n;
    return n;
  }

  /**
   * A shadow view's caster list (shadow-frame.ts cullCasters) through the tree, with `local` a local light's position
   * and range (x, y, z, r) or null for a cascade; returns the end in `order`.
   */
  cullCasters(set: DynamicSet, planes: Float32Array, list: DynamicSet['list'], order: Uint32Array, base: number, local: Float64Array | null): number {
    const limit = set.casterSegs > 0 ? set.segEnd[set.casterSegs - 1] : 0;
    this.mark(set, planes, limit, true, local);
    list.count = 0;
    return this.emit(set, list, order, base, set.casterSegs, null);
  }
}
