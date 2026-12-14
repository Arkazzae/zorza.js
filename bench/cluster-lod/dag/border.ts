import type { Triangle } from '../geometry.ts';

export interface GroupBorder {
  /** Vertices of the group also used, by position, outside it, and the group's attribute seam vertices. */
  readonly border: Set<number>;
  /** Vertices the simplifier must keep: the group's outer border, its ring and the attribute seams. */
  readonly locks: Set<number>;
  /** Triangles outside the group that touch its border, every vertex locked. */
  readonly ring: Triangle[];
}

/**
 * The surface at one level: the open clusters and every parentless cluster below them. For a group of open
 * clusters, its outer border is the set of vertices whose position is also used by a surface triangle outside
 * the group. It is found again at every level, so a border locked at one level is interior at the next.
 *
 * The ring exists for the simplifier, which sees only the triangles it is given: passed in with all its
 * vertices locked, the ring makes every edge between two border vertices visible to the link condition, so no
 * collapse inside the group can create an edge that already exists outside it.
 */
export function levelSurface(clusters: readonly Uint32Array[], weld: Uint32Array): (members: ArrayLike<number>, seams: ReadonlySet<number>) => GroupBorder {
  const starts = new Uint32Array(clusters.length + 1);
  for (let c = 0; c < clusters.length; c++) starts[c + 1] = starts[c] + clusters[c].length / 3;
  const total = starts[clusters.length], flat = new Uint32Array(total * 3);
  for (let c = 0; c < clusters.length; c++) flat.set(clusters[c], 3 * starts[c]);
  // Surface triangles around each position.
  const offsets = new Uint32Array(weld.length + 1);
  for (let i = 0; i < flat.length; i++) offsets[weld[flat[i]] + 1]++;
  for (let w = 0; w < weld.length; w++) offsets[w + 1] += offsets[w];
  const around = new Uint32Array(flat.length), fill = offsets.slice(0, weld.length);
  for (let i = 0; i < flat.length; i++) around[fill[weld[flat[i]]]++] = (i - i % 3) / 3;
  const inside = new Int32Array(total).fill(-1), inRing = new Int32Array(total).fill(-1);
  let stamp = 0;

  return (members, seams) => {
    // Only seam vertices the group uses matter to the simplifier, which looks up the vertices it is given.
    const group = stamp++, locks = new Set<number>(), border = new Set<number>(), ring: Triangle[] = [];
    for (let m = 0; m < members.length; m++) inside.fill(group, starts[members[m]], starts[members[m] + 1]);
    for (let m = 0; m < members.length; m++) {
      const c = members[m];
      for (let i = 3 * starts[c]; i < 3 * starts[c + 1]; i++) {
        const v = flat[i], w = weld[v];
        if (seams.has(v)) { border.add(v); locks.add(v); }
        for (let e = offsets[w]; e < offsets[w + 1]; e++) {
          const t = around[e];
          if (inside[t] === group) continue;
          border.add(v);
          locks.add(v);
          if (inRing[t] === group) continue;
          inRing[t] = group;
          ring.push([flat[3 * t], flat[3 * t + 1], flat[3 * t + 2]]);
          locks.add(flat[3 * t]).add(flat[3 * t + 1]).add(flat[3 * t + 2]);
        }
      }
    }
    return { border, locks, ring };
  };
}

/**
 * Edges of `output` that join two border positions and do not exist in `input`. Two groups that share a border,
 * or the two charts along a seam, may each create the same such edge, leaving coincident slivers with four
 * triangles on one edge.
 */
export function newBorderEdges(input: readonly Triangle[], output: Uint32Array, border: ReadonlySet<number>, weld: Uint32Array): [number, number][] {
  const stride = weld.length, onBorder = new Set<number>();
  for (const v of border) onBorder.add(weld[v]);
  const known = new Set<number>();
  for (const tri of input) {
    for (let k = 0; k < 3; k++) {
      const a = weld[tri[k]], b = weld[tri[(k + 1) % 3]];
      known.add(Math.min(a, b) * stride + Math.max(a, b));
    }
  }
  const found: [number, number][] = [];
  for (let t = 0; t < output.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const u = output[t + k], v = output[t + (k + 1) % 3], a = weld[u], b = weld[v];
      if (onBorder.has(a) && onBorder.has(b) && !known.has(Math.min(a, b) * stride + Math.max(a, b))) found.push([u, v]);
    }
  }
  return found;
}
