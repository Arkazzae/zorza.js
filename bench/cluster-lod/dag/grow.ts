// Greedy region growth shared by clustering (items are triangles) and grouping (items are clusters).
// Each part starts at the most constrained free item beside the previous part, then repeatedly takes the
// neighbour sharing the most edges with it, then the one with the most edges already closed, nearest to its
// centroid on ties. When no neighbour fits, the spatial fallback takes, among the free items close in Morton
// order, the nearest one within the reach of a full part or the nearest untouched piece (connected component)
// that fits; otherwise the part closes. Parts left below the minimum then join the neighbouring part they
// share the most edges with, or optionally the part with the nearest centroid.

export interface GrowGraph {
  readonly count: number;
  /** Three lanes per item. */
  readonly centroids: Float64Array;
  /** Compressed rows: neighbours of item i are targets[offsets[i]] to targets[offsets[i + 1] - 1]. */
  readonly offsets: Uint32Array;
  readonly targets: Uint32Array;
  /** Shared edges with each neighbour. */
  readonly weights: Uint32Array;
}

export interface GrowRules {
  /** Preferred items per part. Part sizes are balanced around it. */
  readonly preferred: number;
  /** Hard maximum items per part. */
  readonly maximum: number;
  /** Parts below this size try to join another part after growth. */
  readonly minimum: number;
  /** Whether a part below the minimum with no neighbouring part that fits may join the nearest part. */
  readonly mergeNearest: boolean;
  /** Extra cost of adding an item to the open part, lower is better, or -1 when it does not fit. */
  readonly cost?: (item: number) => number;
  readonly open?: () => void;
  readonly add?: (item: number) => void;
  /** Extra test for joining two parts after growth. */
  readonly canMerge?: (a: readonly number[], b: readonly number[]) => boolean;
}

export interface Parts {
  /** Items in part order, each part in the order it grew. */
  readonly items: Uint32Array;
  /** Part p holds items[offsets[p]] to items[offsets[p + 1] - 1]. */
  readonly offsets: Uint32Array;
}

/** The number of free items examined on each side in Morton order by the spatial fallback. */
const WINDOW = 8;
/** Reach of the spatial fallback, in radii of a full part. */
const REACH = 3;
/** Radius of a part of n items over sqrt(n) times the spacing of adjacent items, for a flat patch. */
const FULL_RADIUS = 0.65;

function mortonOrder(count: number, centroids: Float64Array): { order: Uint32Array; rank: Uint32Array } {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) {
    for (let a = 0; a < 3; a++) {
      const c = centroids[3 * i + a];
      if (c < min[a]) min[a] = c;
      if (c > max[a]) max[a] = c;
    }
  }
  const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const scale = extent > 0 ? 1023 / extent : 0;
  const keys = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    let code = 0;
    const q0 = Math.min(1023, Math.floor((centroids[3 * i] - min[0]) * scale));
    const q1 = Math.min(1023, Math.floor((centroids[3 * i + 1] - min[1]) * scale));
    const q2 = Math.min(1023, Math.floor((centroids[3 * i + 2] - min[2]) * scale));
    for (let bit = 9; bit >= 0; bit--) code = code * 8 + ((q0 >> bit & 1) << 2 | (q1 >> bit & 1) << 1 | (q2 >> bit & 1));
    keys[i] = code * count + i;
  }
  keys.sort();
  const order = new Uint32Array(count), rank = new Uint32Array(count);
  for (let r = 0; r < count; r++) {
    const item = keys[r] % count;
    order[r] = item;
    rank[item] = r;
  }
  return { order, rank };
}

/** Connected components of the item graph. */
function components(graph: GrowGraph): { component: Uint32Array; size: Uint32Array } {
  const { count, offsets, targets } = graph;
  const parent = new Int32Array(count);
  for (let i = 0; i < count; i++) parent[i] = i;
  const find = (i: number) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  for (let i = 0; i < count; i++) {
    for (let e = offsets[i]; e < offsets[i + 1]; e++) {
      const a = find(i), b = find(targets[e]);
      if (a !== b) parent[a] = b;
    }
  }
  const component = new Uint32Array(count), size = new Uint32Array(count);
  for (let i = 0; i < count; i++) size[component[i] = find(i)]++;
  return { component, size };
}

export function grow(graph: GrowGraph, rules: GrowRules): Parts {
  const { count, centroids, offsets, targets, weights } = graph;
  const { preferred, maximum, cost, open, add } = rules;
  const { order, rank } = mortonOrder(count, centroids);
  const { component, size: pieceSize } = components(graph);
  const touched = new Uint8Array(count);
  const part = new Int32Array(count).fill(-1);
  const gain = new Uint32Array(count), gainPart = new Int32Array(count).fill(-1);
  const free = new Uint32Array(count);
  for (let i = 0; i < count; i++) free[i] = offsets[i + 1] - offsets[i];
  // Next free rank at or after r, previous free rank at or before r (shifted by one, zero means none).
  const nextFree = new Int32Array(count + 1), prevFree = new Int32Array(count + 1);
  for (let r = 0; r <= count; r++) { nextFree[r] = r; prevFree[r] = r; }
  const findNext = (r: number) => {
    while (nextFree[r] !== r) { nextFree[r] = nextFree[nextFree[r]]; r = nextFree[r]; }
    return r;
  };
  const findPrev = (r: number) => {
    while (prevFree[r] !== r) { prevFree[r] = prevFree[prevFree[r]]; r = prevFree[r]; }
    return r;
  };

  const items = new Uint32Array(count), partOffsets: number[] = [0];
  let placed = 0, parts = 0, frontier: number[] = [];
  const centre = [0, 0, 0];
  let spread = 0, linked = 0, meanSpacing = 0;
  const gap = (i: number, j: number) => Math.hypot(centroids[3 * i] - centroids[3 * j],
    centroids[3 * i + 1] - centroids[3 * j + 1], centroids[3 * i + 2] - centroids[3 * j + 2]);
  for (let i = 0; i < count; i++) for (let e = offsets[i]; e < offsets[i + 1]; e++) meanSpacing += gap(i, targets[e]);
  meanSpacing /= Math.max(1, offsets[count]);

  const distance = (item: number) => {
    const x = centroids[3 * item] - centre[0], y = centroids[3 * item + 1] - centre[1], z = centroids[3 * item + 2] - centre[2];
    return x * x + y * y + z * z;
  };

  function take(item: number, size: number): void {
    part[item] = parts;
    touched[component[item]] = 1;
    items[placed++] = item;
    const r = rank[item];
    nextFree[r] = r + 1;
    prevFree[r + 1] = r;
    for (let a = 0; a < 3; a++) centre[a] += (centroids[3 * item + a] - centre[a]) / (size + 1);
    for (let e = offsets[item]; e < offsets[item + 1]; e++) {
      const j = targets[e];
      free[j]--;
      if (part[j] === parts && j !== item) { spread += gap(item, j); linked++; }
      if (part[j] >= 0) continue;
      if (gainPart[j] !== parts) { gainPart[j] = parts; gain[j] = 0; frontier.push(j); }
      gain[j] += weights[e];
    }
    add?.(item);
  }

  /** Best fitting frontier item, dropping items that were taken. */
  function bestNeighbour(): number {
    let best = -1, bestGain = 0, bestCost = 0, bestDistance = 0;
    for (let f = 0; f < frontier.length; f++) {
      const j = frontier[f];
      if (part[j] >= 0) { frontier[f--] = frontier[frontier.length - 1]; frontier.pop(); continue; }
      const extra = cost ? cost(j) : 0;
      if (extra < 0) continue;
      // Shared edges with the part first, then edges closed by any part or the border, so that growth hugs
      // what is already taken and leaves fewer pockets.
      const degree = offsets[j + 1] - offsets[j];
      const g = gain[j] * 64 + (degree - free[j]) * 8 - degree;
      if (best >= 0 && (g < bestGain || g === bestGain && extra > bestCost)) continue;
      const d = distance(j);
      if (best >= 0 && g === bestGain && extra === bestCost && (d > bestDistance || d === bestDistance && rank[j] > rank[best])) continue;
      best = j; bestGain = g; bestCost = extra; bestDistance = d;
    }
    return best;
  }

  /**
   * Among the free items close in Morton order to the last item taken, the nearest that either lies within the
   * reach of a full part around the centre, or starts an untouched piece that fits the room left.
   */
  function nearestPiece(last: number, size: number, target: number): number {
    let best = -1, bestDistance = Infinity;
    // Three radii of a full part, judged from the spacing between adjacent items of this part (or of the
    // whole input when it has none yet), so that neither a chain of jumps nor an elongated part spreads it.
    const spacing = linked ? spread / linked : meanSpacing;
    const radius = FULL_RADIUS * Math.sqrt(target) * spacing, reach = (REACH * radius) ** 2;
    const consider = (j: number) => {
      if (cost && cost(j) < 0) return;
      const d = distance(j);
      if (d > reach && (touched[component[j]] || pieceSize[component[j]] > target - size)) return;
      if (d < bestDistance || d === bestDistance && rank[j] < rank[best]) { best = j; bestDistance = d; }
    };
    for (let r = findNext(rank[last]), n = 0; r < count && n < WINDOW; r = findNext(r + 1), n++) consider(order[r]);
    for (let r = findPrev(rank[last] + 1), n = 0; r > 0 && n < WINDOW; r = findPrev(r - 1), n++) consider(order[r - 1]);
    return best;
  }

  let seed = -1;
  while (placed < count) {
    if (seed < 0 || part[seed] >= 0) seed = order[findNext(0)];
    const remaining = count - placed;
    const left = Math.max(1, Math.round(remaining / preferred), Math.ceil(remaining / maximum));
    const target = Math.ceil(remaining / left);
    frontier = [];
    centre[0] = centroids[3 * seed]; centre[1] = centroids[3 * seed + 1]; centre[2] = centroids[3 * seed + 2];
    open?.();
    spread = 0;
    linked = 0;
    let size = 0, last = seed;
    if (cost && cost(seed) < 0) throw new RangeError('Cluster LOD: an item does not fit an empty part');
    take(seed, size++);
    while (size < target) {
      let next = bestNeighbour();
      if (next < 0) next = nearestPiece(last, size, target);
      if (next < 0) break;
      take(next, size++);
      last = next;
    }
    partOffsets.push(placed);
    // The next part starts at the most constrained free item beside this one.
    seed = -1;
    for (const j of frontier) {
      if (part[j] >= 0) continue;
      if (seed < 0 || free[j] < free[seed] || free[j] === free[seed] && rank[j] < rank[seed]) seed = j;
    }
    parts++;
  }
  return mergeSmall(graph, rules, items, partOffsets, part);
}

/** Parts below the minimum join the neighbouring part they share the most edges with, if the result fits. */
function mergeSmall(graph: GrowGraph, rules: GrowRules, items: Uint32Array, partOffsets: readonly number[], part: Int32Array): Parts {
  const { centroids, offsets, targets, weights } = graph, { minimum, maximum, mergeNearest, canMerge } = rules;
  const parts = partOffsets.length - 1;
  const members = Array.from({ length: parts }, (_, p) => Array.from(items.subarray(partOffsets[p], partOffsets[p + 1])));
  const label = Int32Array.from({ length: parts }, (_, p) => p);
  const find = (p: number) => { while (label[p] !== p) p = label[p] = label[label[p]]; return p; };
  const centre = (list: readonly number[], a: number) => list.reduce((sum, i) => sum + centroids[3 * i + a], 0) / list.length;
  const fits = (p: number, q: number) => members[p].length + members[q].length <= maximum && (!canMerge || canMerge(members[p], members[q]));
  const small = Array.from({ length: parts }, (_, p) => p).filter(p => members[p].length < minimum);
  small.sort((a, b) => members[a].length - members[b].length || a - b);
  for (const p of small) {
    if (find(p) !== p || members[p].length >= minimum) continue;
    const shared = new Map<number, number>();
    for (const i of members[p]) {
      for (let e = offsets[i]; e < offsets[i + 1]; e++) {
        const q = find(part[targets[e]]);
        if (q !== p) shared.set(q, (shared.get(q) ?? 0) + weights[e]);
      }
    }
    let best = -1, bestShared = 0;
    for (const [q, w] of shared) if ((w > bestShared || w === bestShared && q < best) && fits(p, q)) { best = q; bestShared = w; }
    if (best < 0 && mergeNearest) {
      const x = centre(members[p], 0), y = centre(members[p], 1), z = centre(members[p], 2);
      let bestDistance = Infinity;
      for (let q = 0; q < parts; q++) {
        if (q === p || find(q) !== q) continue;
        const d = Math.hypot(centre(members[q], 0) - x, centre(members[q], 1) - y, centre(members[q], 2) - z);
        if (d < bestDistance && fits(p, q)) { bestDistance = d; best = q; }
      }
    }
    if (best < 0) continue;
    label[p] = best;
    for (const i of members[p]) members[best].push(i);
    members[p] = [];
  }
  const merged = new Uint32Array(items.length), mergedOffsets: number[] = [0];
  let at = 0;
  for (const list of members) {
    if (!list.length) continue;
    merged.set(list, at);
    mergedOffsets.push(at += list.length);
  }
  return { items: merged, offsets: Uint32Array.from(mergedOffsets) };
}
