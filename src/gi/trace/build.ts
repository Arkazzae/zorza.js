import { MAX_DEPTH, NODE_COUNT, NODE_FIRST, NODE_WORDS, storeDown, storeUp } from './layout.ts';

/** Bins per axis of the binned surface area heuristic (Wald 2007), for nodes of at least 2 × BINS items. */
const BINS = 32;
/** Cost of visiting a node relative to testing one triangle, in the SAH. */
const TRAVERSAL_COST = 1;

/**
 * Levels a set of `count` items still needs below its node when every split halves it, until no leaf holds more than
 * `leaf` items: ⌈log2 ⌈count / leaf⌉⌉.
 */
function levelsNeeded(count: number, leaf: number): number {
  const leaves = Math.ceil(count / leaf);
  let levels = 0;
  while (2 ** levels < leaves) levels++;
  return levels;
}

/**
 * Builds a binary tree of node records over item boxes with binned SAH. Scratch is sized once for a capacity and
 * reused, so the per-frame rebuild of the top tree allocates nothing.
 *
 * Depth bound. Every node of n items at depth d keeps d + levelsNeeded(n) ≤ MAX_DEPTH. The root holds it because
 * levelsNeeded(n) ≤ 32 for any n below 2^32 × leaf. A split is kept only if the larger child holds it at d + 1;
 * otherwise the node is split at the count median, and since ⌈⌈n/2⌉ / leaf⌉ = ⌈⌈n / leaf⌉ / 2⌉, the larger half
 * needs exactly one level less, so the children hold it too. A node with levelsNeeded(n) = 0 has n ≤ leaf and becomes
 * a leaf at the latest at depth MAX_DEPTH. Hence no node is deeper than MAX_DEPTH and no leaf holds more than `leaf`.
 */
export class TreeBuilder {
  readonly capacity: number;
  /** Item order. Leaves are ranges of it. */
  readonly order: Uint32Array;
  readonly #centroids: Float32Array;
  readonly #binCount = new Int32Array(3 * BINS);
  readonly #binBox = new Float64Array(3 * BINS * 6);
  readonly #rightArea = new Float64Array(BINS);
  readonly #rightCount = new Int32Array(BINS);
  /** Pending nodes as (node, start, end, depth). Depth-first, so at most MAX_DEPTH + 2 are pending. */
  readonly #work = new Int32Array(4 * (MAX_DEPTH + 2));
  readonly #box = new Float64Array(6);
  /** Centroid bounds and box extents of the node being split, passed through memory: a double argument to a call V8
   * does not inline is boxed, and the top tree is rebuilt per frame. */
  readonly #bounds = new Float64Array(9);
  /** Depth of the deepest leaf of the last build, in edges from the root. */
  depth = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.order = new Uint32Array(capacity);
    this.#centroids = new Float32Array(capacity * 3);
  }

  /**
   * Writes the tree over items 0 … count − 1 to node records 0 … (return − 1) of `nodes`/`words`, root first.
   * `boxes` holds min xyz then max xyz per item. Node boxes are the union of their items' boxes widened by `pad` and
   * rounded outward to f32. Interior nodes get (first child, 0); leaves get (start in `order`, item count).
   * Child indices are relative to record 0: the caller relocates them.
   */
  build(boxes: Float32Array, count: number, nodes: Float32Array, words: Uint32Array, leaf: number, pad: number): number {
    const order = this.order, centroids = this.#centroids, work = this.#work, box = this.#box;
    for (let i = 0; i < count; i++) {
      order[i] = i;
      const o = i * 6;
      centroids[i * 3] = 0.5 * (boxes[o] + boxes[o + 3]);
      centroids[i * 3 + 1] = 0.5 * (boxes[o + 1] + boxes[o + 4]);
      centroids[i * 3 + 2] = 0.5 * (boxes[o + 2] + boxes[o + 5]);
    }
    let nodeCount = 1, pending = 1;
    work[0] = 0; work[1] = 0; work[2] = count; work[3] = 0;
    this.depth = 0;
    while (pending > 0) {
      pending--;
      const node = work[pending * 4], start = work[pending * 4 + 1], end = work[pending * 4 + 2], depth = work[pending * 4 + 3];
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      let cminX = Infinity, cminY = Infinity, cminZ = Infinity, cmaxX = -Infinity, cmaxY = -Infinity, cmaxZ = -Infinity;
      for (let i = start; i < end; i++) {
        const item = order[i], o = item * 6, c = item * 3;
        if (boxes[o] < minX) minX = boxes[o];
        if (boxes[o + 1] < minY) minY = boxes[o + 1];
        if (boxes[o + 2] < minZ) minZ = boxes[o + 2];
        if (boxes[o + 3] > maxX) maxX = boxes[o + 3];
        if (boxes[o + 4] > maxY) maxY = boxes[o + 4];
        if (boxes[o + 5] > maxZ) maxZ = boxes[o + 5];
        const cx = centroids[c], cy = centroids[c + 1], cz = centroids[c + 2];
        if (cx < cminX) cminX = cx;
        if (cx > cmaxX) cmaxX = cx;
        if (cy < cminY) cminY = cy;
        if (cy > cmaxY) cmaxY = cy;
        if (cz < cminZ) cminZ = cz;
        if (cz > cmaxZ) cmaxZ = cz;
      }
      box[0] = minX - pad; box[1] = minY - pad; box[2] = minZ - pad;
      box[3] = maxX + pad; box[4] = maxY + pad; box[5] = maxZ + pad;
      const n0 = node * NODE_WORDS;
      storeDown(box, 0, nodes, words, n0); storeDown(box, 1, nodes, words, n0 + 1); storeDown(box, 2, nodes, words, n0 + 2);
      storeUp(box, 3, nodes, words, n0 + 4); storeUp(box, 4, nodes, words, n0 + 5); storeUp(box, 5, nodes, words, n0 + 6);
      if (depth > this.depth) this.depth = depth;
      const n = end - start;
      let mid = -1;
      if (n > 1 && depth < MAX_DEPTH) {
        const bounds = this.#bounds;
        bounds[0] = cminX; bounds[1] = cminY; bounds[2] = cminZ; bounds[3] = cmaxX; bounds[4] = cmaxY; bounds[5] = cmaxZ;
        bounds[6] = maxX - minX; bounds[7] = maxY - minY; bounds[8] = maxZ - minZ;
        mid = this.#split(boxes, start, end, depth, leaf);
      }
      if (mid < 0) {
        words[n0 + NODE_FIRST] = start;
        words[n0 + NODE_COUNT] = n;
        continue;
      }
      const child = nodeCount;
      nodeCount += 2;
      words[n0 + NODE_FIRST] = child;
      words[n0 + NODE_COUNT] = 0;
      let w = pending * 4;
      work[w] = child + 1; work[w + 1] = mid; work[w + 2] = end; work[w + 3] = depth + 1;
      w += 4;
      work[w] = child; work[w + 1] = start; work[w + 2] = mid; work[w + 3] = depth + 1;
      pending += 2;
    }
    return nodeCount;
  }

  /**
   * Chooses how to split order[start, end) and partitions it. Returns the first index of the right half, or −1 to
   * make a leaf.
   */
  #split(boxes: Float32Array, start: number, end: number, depth: number, leaf: number): number {
    const n = end - start, order = this.order, centroids = this.#centroids, bounds = this.#bounds;
    const cminX = bounds[0], cminY = bounds[1], cminZ = bounds[2], cmaxX = bounds[3], cmaxY = bounds[4], cmaxZ = bounds[5];
    const ex = bounds[6], ey = bounds[7], ez = bounds[8];
    // About two items per bin below 2 × BINS items: a 32,768-triangle torus then builds in 0.8 of the time, and its
    // SAH cost rises by 0.01%. Slots keep the BINS stride per axis.
    const bins = n < 2 * BINS ? Math.max(4, n >> 1) : BINS;
    const binCount = this.#binCount, binBox = this.#binBox, rightArea = this.#rightArea, rightCount = this.#rightCount;
    binCount.fill(0);
    for (let axis = 0; axis < 3; axis++) for (let bin = 0; bin < bins; bin++) {
      const o = (axis * BINS + bin) * 6;
      binBox[o] = binBox[o + 1] = binBox[o + 2] = Infinity;
      binBox[o + 3] = binBox[o + 4] = binBox[o + 5] = -Infinity;
    }
    const extX = cmaxX - cminX, extY = cmaxY - cminY, extZ = cmaxZ - cminZ;
    // Slightly below bins so the largest centroid lands in the last bin.
    const sx = extX > 0 ? bins * (1 - 2 ** -20) / extX : 0;
    const sy = extY > 0 ? bins * (1 - 2 ** -20) / extY : 0;
    const sz = extZ > 0 ? bins * (1 - 2 ** -20) / extZ : 0;
    for (let i = start; i < end; i++) {
      const item = order[i], o = item * 6, c = item * 3;
      for (let axis = 0; axis < 3; axis++) {
        const scale = axis === 0 ? sx : axis === 1 ? sy : sz;
        if (scale === 0) continue;
        const low = axis === 0 ? cminX : axis === 1 ? cminY : cminZ;
        let bin = Math.floor((centroids[c + axis] - low) * scale);
        if (bin > bins - 1) bin = bins - 1;
        if (bin < 0) bin = 0;
        const slot = axis * BINS + bin, b = slot * 6;
        binCount[slot]++;
        if (boxes[o] < binBox[b]) binBox[b] = boxes[o];
        if (boxes[o + 1] < binBox[b + 1]) binBox[b + 1] = boxes[o + 1];
        if (boxes[o + 2] < binBox[b + 2]) binBox[b + 2] = boxes[o + 2];
        if (boxes[o + 3] > binBox[b + 3]) binBox[b + 3] = boxes[o + 3];
        if (boxes[o + 4] > binBox[b + 4]) binBox[b + 4] = boxes[o + 4];
        if (boxes[o + 5] > binBox[b + 5]) binBox[b + 5] = boxes[o + 5];
      }
    }
    let bestAxis = -1, bestBin = -1, bestCost = Infinity, bestLeft = 0;
    for (let axis = 0; axis < 3; axis++) {
      if ((axis === 0 ? sx : axis === 1 ? sy : sz) === 0) continue;
      // Right sweep: rightArea[b] and rightCount[b] describe bins b + 1 … bins − 1.
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, count = 0;
      rightArea[bins - 1] = 0; rightCount[bins - 1] = 0;
      for (let bin = bins - 1; bin > 0; bin--) {
        const slot = axis * BINS + bin, b = slot * 6;
        count += binCount[slot];
        if (binBox[b] < x0) x0 = binBox[b];
        if (binBox[b + 1] < y0) y0 = binBox[b + 1];
        if (binBox[b + 2] < z0) z0 = binBox[b + 2];
        if (binBox[b + 3] > x1) x1 = binBox[b + 3];
        if (binBox[b + 4] > y1) y1 = binBox[b + 4];
        if (binBox[b + 5] > z1) z1 = binBox[b + 5];
        const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
        rightArea[bin - 1] = count > 0 ? dx * dy + dy * dz + dz * dx : 0;
        rightCount[bin - 1] = count;
      }
      x0 = y0 = z0 = Infinity; x1 = y1 = z1 = -Infinity; count = 0;
      for (let bin = 0; bin < bins - 1; bin++) {
        const slot = axis * BINS + bin, b = slot * 6;
        count += binCount[slot];
        if (binBox[b] < x0) x0 = binBox[b];
        if (binBox[b + 1] < y0) y0 = binBox[b + 1];
        if (binBox[b + 2] < z0) z0 = binBox[b + 2];
        if (binBox[b + 3] > x1) x1 = binBox[b + 3];
        if (binBox[b + 4] > y1) y1 = binBox[b + 4];
        if (binBox[b + 5] > z1) z1 = binBox[b + 5];
        const right = rightCount[bin];
        if (count === 0 || right === 0) continue;
        const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
        const cost = (dx * dy + dy * dz + dz * dx) * count + rightArea[bin] * right;
        if (cost < bestCost) { bestCost = cost; bestAxis = axis; bestBin = bin; bestLeft = count; }
      }
    }
    if (bestAxis < 0) {
      // Every centroid coincides: no plane separates them. Only the leaf bound forces a split.
      return n <= leaf ? -1 : this.#median(start, end, 0);
    }
    const area = ex * ey + ey * ez + ez * ex;
    if (n <= leaf && (area <= 0 || n <= TRAVERSAL_COST + bestCost / area)) return -1;
    if (depth + 1 + levelsNeeded(Math.max(bestLeft, n - bestLeft), leaf) > MAX_DEPTH) {
      return this.#median(start, end, extX >= extY && extX >= extZ ? 0 : extY >= extZ ? 1 : 2);
    }
    const low = bestAxis === 0 ? cminX : bestAxis === 1 ? cminY : cminZ;
    const scale = bestAxis === 0 ? sx : bestAxis === 1 ? sy : sz;
    let i = start, j = end - 1;
    while (i <= j) {
      let bin = Math.floor((centroids[order[i] * 3 + bestAxis] - low) * scale);
      if (bin > bins - 1) bin = bins - 1;
      if (bin <= bestBin) {
        i++;
      } else {
        const swap = order[i];
        order[i] = order[j];
        order[j] = swap;
        j--;
      }
    }
    return i;
  }

  /** Splits order[start, end) at its middle by centroid on `axis` (quickselect), returning the middle. */
  #median(start: number, end: number, axis: number): number {
    const order = this.order, centroids = this.#centroids, mid = (start + end) >> 1;
    let lo = start, hi = end - 1;
    while (lo < hi) {
      const pivot = centroids[order[(lo + hi) >> 1] * 3 + axis];
      let i = lo, j = hi;
      while (i <= j) {
        while (centroids[order[i] * 3 + axis] < pivot) i++;
        while (centroids[order[j] * 3 + axis] > pivot) j--;
        if (i <= j) {
          const swap = order[i];
          order[i] = order[j];
          order[j] = swap;
          i++;
          j--;
        }
      }
      if (mid <= j) hi = j;
      else if (mid >= i) lo = i;
      else break;
    }
    return mid;
  }
}
