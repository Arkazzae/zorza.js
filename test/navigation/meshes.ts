// Meshes and reference searches for the navigation tests and measurements. Nothing here uses the code under test
// beyond the mesh data form.
import type { NavMeshData } from '../../src/navigation/index.ts';

export function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A w × h grid of 1 m cells with a share of them missing; quads, or two triangles each with jittered vertices. */
export function gridMesh(w: number, h: number, holes: number, seed: number, options: { triangles?: boolean; jitter?: number } = {}): { data: NavMeshData; blocked: Uint8Array } {
  const next = random(seed), jitter = options.jitter ?? 0;
  const vertices: number[] = [], polygons: number[][] = [], blocked = new Uint8Array(w * h);
  for (let j = 0; j <= h; j++) for (let i = 0; i <= w; i++) vertices.push(i + (next() - 0.5) * jitter, 0, j + (next() - 0.5) * jitter);
  const at = (i: number, j: number): number => j * (w + 1) + i;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (next() < holes) { blocked[j * w + i] = 1; continue; }
      if (options.triangles) {
        polygons.push([at(i, j), at(i + 1, j), at(i + 1, j + 1)], [at(i, j), at(i + 1, j + 1), at(i, j + 1)]);
      } else polygons.push([at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)]);
    }
  }
  return { data: { vertices, polygons }, blocked };
}

/**
 * The same w × h grid as a mesh prepared for an agent of radius r (below 0.5): every cell is cut at r from its
 * sides, and the parts within r of a missing cell or of the outside are left out. No route on it comes nearer to a
 * wall than r.
 */
export function preparedGridMesh(w: number, h: number, blocked: Uint8Array, r: number): NavMeshData {
  const cuts = (n: number): number[] => Array.from({ length: n }, (_, i) => [i, i + r, i + 1 - r]).flat().concat(n);
  const xs = cuts(w), zs = cuts(h), vertices: number[] = [], polygons: number[][] = [];
  for (const z of zs) for (const x of xs) vertices.push(x, 0, z);
  const solid = (i: number, j: number): boolean => i < 0 || j < 0 || i >= w || j >= h || blocked[j * w + i] === 1;
  for (let j = 0; j + 1 < zs.length; j++) {
    for (let i = 0; i + 1 < xs.length; i++) {
      const cx = Math.floor(i / 3), cz = Math.floor(j / 3);
      // −1 in the strip along the lower side, 1 along the upper one, 0 between.
      const sx = (i % 3 === 0 ? -1 : i % 3 === 2 ? 1 : 0), sz = (j % 3 === 0 ? -1 : j % 3 === 2 ? 1 : 0);
      if (solid(cx, cz) || (sx && solid(cx + sx, cz)) || (sz && solid(cx, cz + sz)) || (sx && sz && solid(cx + sx, cz + sz))) continue;
      const a = j * xs.length + i;
      polygons.push([a, a + 1, a + xs.length + 1, a + xs.length]);
    }
  }
  return { vertices, polygons };
}

/**
 * The separate visibility search: the length over XZ of the shortest path between two points of any mesh, or
 * Infinity. It is a Dijkstra search over the graph of the wall vertices, one node for each fan of polygons around a
 * vertex, where two nodes are joined when the straight segment between them is covered by polygons that follow one
 * another through open edges. So a path cannot squeeze between two polygons that only touch at a point. `closed` lists
 * edges that count as walls. It shares nothing with the code under test but the data form.
 */
export function visibilitySearch(data: NavMeshData, closed: readonly (readonly number[])[] = []): (start: ArrayLike<number>, goal: ArrayLike<number>) => number {
  const v = data.vertices;
  const polygons = (data.polygons as number[][]).map((poly) => {
    let area = 0;
    poly.forEach((a, i) => {
      const b = poly[(i + 1) % poly.length];
      area += v[a * 3] * v[b * 3 + 2] - v[b * 3] * v[a * 3 + 2];
    });
    return area > 0 ? poly : [...poly].reverse();
  });
  const key = (a: number, b: number): string => a < b ? `${a},${b}` : `${b},${a}`;
  const shut = new Set(closed.map(([a, b]) => key(a, b)));
  const sides = new Map<string, number[]>();
  polygons.forEach((poly, p) => poly.forEach((a, i) => {
    const k = key(a, poly[(i + 1) % poly.length]);
    if (!shut.has(k)) sides.set(k, [...sides.get(k) ?? [], p]);
  }));
  const around: number[][] = polygons.map(() => []);
  const fans = new Map<number, Map<number, number>>(), onWall = new Set<number>();
  for (const [p, poly] of polygons.entries()) for (const a of poly) {
    if (!fans.has(a)) fans.set(a, new Map());
    fans.get(a)!.set(p, p);
  }
  const root = (fan: Map<number, number>, p: number): number => fan.get(p) === p ? p : root(fan, fan.get(p)!);
  polygons.forEach((poly, p) => poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length], both = sides.get(key(a, b));
    if (!both || both.length < 2) { onWall.add(a); onWall.add(b); return; }
    const q = both[0] === p ? both[1] : both[0];
    around[p].push(q);
    for (const end of [a, b]) { const fan = fans.get(end)!; fan.set(root(fan, p), root(fan, q)); }
  }));

  /** The part [t0, t1] of the segment inside polygon p, or null. */
  const inside = (p: number, ax: number, az: number, bx: number, bz: number): [number, number] | null => {
    let t0 = 0, t1 = 1;
    const poly = polygons[p];
    for (let i = 0; i < poly.length; i++) {
      const c = poly[i] * 3, d = poly[(i + 1) % poly.length] * 3;
      const ex = v[d] - v[c], ez = v[d + 2] - v[c + 2], length = Math.hypot(ex, ez);
      const sa = (ex * (az - v[c + 2]) - ez * (ax - v[c])) / length, sb = (ex * (bz - v[c + 2]) - ez * (bx - v[c])) / length;
      if (sa < -1e-9 && sb < -1e-9) return null;
      if (sa < -1e-9) t0 = Math.max(t0, (-1e-9 - sa) / (sb - sa));
      else if (sb < -1e-9) t1 = Math.min(t1, (sa + 1e-9) / (sa - sb));
    }
    return t0 <= t1 ? [t0, t1] : null;
  };
  const stamp = new Int32Array(polygons.length);
  let turn = 0;
  interface Node { readonly x: number; readonly z: number; readonly polygons: readonly number[] }
  const sees = (a: Node, b: Node): boolean => {
    turn++;
    const todo: [number, [number, number]][] = [];
    for (const p of a.polygons) {
      const part = inside(p, a.x, a.z, b.x, b.z);
      if (part && part[0] <= 1e-7) { stamp[p] = turn; todo.push([p, part]); }
    }
    const last = new Set(b.polygons);
    while (todo.length > 0) {
      const [p, part] = todo.pop()!;
      if (part[1] >= 1 - 1e-7 && last.has(p)) return true;
      for (const q of around[p]) {
        if (stamp[q] === turn) continue;
        const next = inside(q, a.x, a.z, b.x, b.z);
        if (next && next[0] <= part[1] + 1e-7 && next[1] >= part[0] - 1e-7) { stamp[q] = turn; todo.push([q, next]); }
      }
    }
    return false;
  };
  const nodes: Node[] = [];
  for (const a of onWall) {
    const fan = fans.get(a)!, groups = new Map<number, number[]>();
    for (const p of fan.keys()) groups.set(root(fan, p), [...groups.get(root(fan, p)) ?? [], p]);
    for (const list of groups.values()) nodes.push({ x: v[a * 3], z: v[a * 3 + 2], polygons: list });
  }
  const length = (a: Node, b: Node): number => Math.hypot(a.x - b.x, a.z - b.z);
  const edges: [number, number][][] = nodes.map(() => []);
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      if (!sees(nodes[i], nodes[j])) continue;
      const d = length(nodes[i], nodes[j]);
      edges[i].push([j, d]); edges[j].push([i, d]);
    }
  }
  const point = (at: ArrayLike<number>): Node => {
    const x = at[0], z = at[2], list: number[] = [];
    for (let p = 0; p < polygons.length; p++) if (inside(p, x, z, x, z)) list.push(p);
    return { x, z, polygons: list };
  };
  const cost = new Float64Array(nodes.length), done = new Uint8Array(nodes.length);
  return (start, goal) => {
    const from = point(start), to = point(goal);
    if (sees(from, to)) return length(from, to);
    let best = Infinity;
    done.fill(0);
    for (let i = 0; i < nodes.length; i++) cost[i] = sees(from, nodes[i]) ? length(from, nodes[i]) : Infinity;
    for (;;) {
      let at = -1;
      for (let i = 0; i < nodes.length; i++) if (!done[i] && cost[i] < (at < 0 ? Infinity : cost[at])) at = i;
      if (at < 0 || cost[at] >= best) return best;
      done[at] = 1;
      if (cost[at] + length(nodes[at], to) < best && sees(nodes[at], to)) best = cost[at] + length(nodes[at], to);
      for (const [j, d] of edges[at]) cost[j] = Math.min(cost[j], cost[at] + d);
    }
  };
}

/**
 * The experiment's visibility search, for unjittered grid meshes only: Dijkstra over the graph of the corners of the
 * missing cells, on the cells themselves and not the mesh. A path does not pass the single point where two missing
 * cells and two present ones meet diagonally: there is no edge between the two present cells, and no width. The corner
 * graph is built once.
 */
export function gridSearch(w: number, h: number, blocked: Uint8Array): (start: ArrayLike<number>, goal: ArrayLike<number>) => number {
  const solid = (i: number, j: number): boolean => i < 0 || j < 0 || i >= w || j >= h || blocked[j * w + i] === 1;
  const pinch = (i: number, j: number): boolean => solid(i - 1, j - 1) === solid(i, j) && solid(i, j - 1) === solid(i - 1, j)
    && solid(i, j) !== solid(i, j - 1);
  // A segment is clear when it crosses no solid cell's interior, nor runs between two solid cells, nor passes a pinch.
  const clear = (ax: number, az: number, bx: number, bz: number): boolean => {
    const cuts = [0, 1];
    if (bx !== ax) for (let x = Math.ceil(Math.min(ax, bx)); x <= Math.floor(Math.max(ax, bx)); x++) cuts.push((x - ax) / (bx - ax));
    if (bz !== az) for (let z = Math.ceil(Math.min(az, bz)); z <= Math.floor(Math.max(az, bz)); z++) cuts.push((z - az) / (bz - az));
    cuts.sort((p, q) => p - q);
    for (let k = 0; k < cuts.length; k++) {
      const cx = ax + (bx - ax) * cuts[k], cz = az + (bz - az) * cuts[k];
      if (Math.abs(cx - Math.round(cx)) < 1e-9 && Math.abs(cz - Math.round(cz)) < 1e-9 && pinch(Math.round(cx), Math.round(cz))) return false;
      if (k === 0 || cuts[k] - cuts[k - 1] < 1e-9) continue;
      const t = (cuts[k] + cuts[k - 1]) / 2, x = ax + (bx - ax) * t, z = az + (bz - az) * t;
      const i = Math.floor(x), j = Math.floor(z), onX = Math.abs(x - Math.round(x)) < 1e-9, onZ = Math.abs(z - Math.round(z)) < 1e-9;
      if (onX ? solid(Math.round(x) - 1, j) && solid(Math.round(x), j) : onZ ? solid(i, Math.round(z) - 1) && solid(i, Math.round(z)) : solid(i, j)) return false;
    }
    return true;
  };
  // A shortest path bends only around the corner of a solid region. At a pinch there is one such corner on each side,
  // a hair inside the present cell.
  const xs: number[] = [], zs: number[] = [];
  for (let j = 0; j <= h; j++) {
    for (let i = 0; i <= w; i++) {
      const n = Number(solid(i - 1, j - 1)) + Number(solid(i, j - 1)) + Number(solid(i - 1, j)) + Number(solid(i, j));
      if (n === 1) { xs.push(i); zs.push(j); }
      if (!pinch(i, j)) continue;
      for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        if (!solid(i + (sx < 0 ? -1 : 0), j + (sz < 0 ? -1 : 0))) { xs.push(i + sx * 1e-5); zs.push(j + sz * 1e-5); }
      }
    }
  }
  const count = xs.length;
  const edges: [number, number][][] = xs.map(() => []);
  for (let a = 0; a < count; a++) {
    for (let b = a + 1; b < count; b++) {
      if (!clear(xs[a], zs[a], xs[b], zs[b])) continue;
      const d = Math.hypot(xs[a] - xs[b], zs[a] - zs[b]);
      edges[a].push([b, d]); edges[b].push([a, d]);
    }
  }
  const cost = new Float64Array(count), done = new Uint8Array(count);
  return (start, goal) => {
    const sx = start[0], sz = start[2], gx = goal[0], gz = goal[2];
    if (clear(sx, sz, gx, gz)) return Math.hypot(gx - sx, gz - sz);
    let best = Infinity;
    done.fill(0);
    for (let i = 0; i < count; i++) cost[i] = clear(sx, sz, xs[i], zs[i]) ? Math.hypot(xs[i] - sx, zs[i] - sz) : Infinity;
    for (;;) {
      let at = -1;
      for (let i = 0; i < count; i++) if (!done[i] && cost[i] < (at < 0 ? Infinity : cost[at])) at = i;
      if (at < 0 || cost[at] >= best) return best;
      done[at] = 1;
      const rest = Math.hypot(gx - xs[at], gz - zs[at]);
      if (cost[at] + rest < best && clear(xs[at], zs[at], gx, gz)) best = cost[at] + rest;
      for (const [j, d] of edges[at]) cost[j] = Math.min(cost[j], cost[at] + d);
    }
  };
}

export interface ReferenceLink { readonly from: ArrayLike<number>; readonly to: ArrayLike<number>; readonly cost: number }

export interface WeightedSpec {
  /** By area, the cost of a metre. */
  readonly weights: readonly number[];
  readonly spacing: number;
  readonly links?: readonly ReferenceLink[];
  readonly closed?: readonly (readonly number[])[];
}

/**
 * The reference for weighted routes with links: a plain Dijkstra search over the corners a wall sticks into, the
 * vertices where areas meet, the points that split each edge between two areas into equal parts no longer than
 * `spacing`, and the ends of the links. Two nodes are
 * joined when polygons that follow one another through open edges cover the straight segment, at the length of each of
 * its pieces times the cheapest weight of the polygons covering that piece. It shares nothing with the code under test but the data form. It returns the cost and, for a
 * list of x, y, z points, the cost of walking them.
 */
export function weightedSearch(data: NavMeshData, spec: WeightedSpec): {
  search(start: ArrayLike<number>, goal: ArrayLike<number>): number;
  segment(a: ArrayLike<number>, b: ArrayLike<number>): number;
} {
  const v = data.vertices, areas = data.areas ?? [];
  const polygons = (data.polygons as number[][]).map((poly) => {
    let area = 0;
    poly.forEach((a, i) => {
      const b = poly[(i + 1) % poly.length];
      area += v[a * 3] * v[b * 3 + 2] - v[b * 3] * v[a * 3 + 2];
    });
    return area > 0 ? poly : [...poly].reverse();
  });
  const weight = (p: number): number => spec.weights[areas[p] ?? 0] ?? 1;
  const key = (a: number, b: number): string => a < b ? `${a},${b}` : `${b},${a}`;
  const shut = new Set((spec.closed ?? []).map(([a, b]) => key(a, b)));
  const sides = new Map<string, number[]>(), ends = new Map<string, [number, number]>();
  polygons.forEach((poly, p) => poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length], k = key(a, b);
    ends.set(k, [a, b]);
    if (!shut.has(k)) sides.set(k, [...sides.get(k) ?? [], p]);
  }));
  const around: number[][] = polygons.map(() => []);
  const fans = new Map<number, Map<number, number>>();
  for (const [p, poly] of polygons.entries()) for (const a of poly) {
    if (!fans.has(a)) fans.set(a, new Map());
    fans.get(a)!.set(p, p);
  }
  const root = (fan: Map<number, number>, p: number): number => fan.get(p) === p ? p : root(fan, fan.get(p)!);
  for (const [k, both] of sides) {
    if (both.length < 2) continue;
    const [p, q] = both;
    around[p].push(q);
    around[q].push(p);
    for (const end of ends.get(k)!) { const fan = fans.get(end)!; fan.set(root(fan, p), root(fan, q)); }
  }

  const inside = (p: number, ax: number, az: number, bx: number, bz: number): [number, number] | null => {
    let t0 = 0, t1 = 1;
    const poly = polygons[p];
    for (let i = 0; i < poly.length; i++) {
      const c = poly[i] * 3, d = poly[(i + 1) % poly.length] * 3;
      const ex = v[d] - v[c], ez = v[d + 2] - v[c + 2], length = Math.hypot(ex, ez);
      const sa = (ex * (az - v[c + 2]) - ez * (ax - v[c])) / length, sb = (ex * (bz - v[c + 2]) - ez * (bx - v[c])) / length;
      if (sa < -1e-9 && sb < -1e-9) return null;
      if (sa < -1e-9) t0 = Math.max(t0, (-1e-9 - sa) / (sb - sa));
      else if (sb < -1e-9) t1 = Math.min(t1, (sa + 1e-9) / (sa - sb));
    }
    return t0 <= t1 ? [t0, t1] : null;
  };
  interface Node { readonly x: number; readonly z: number; readonly polygons: readonly number[] }
  /**
   * The polygons met walking from a towards b through open edges, and whether the walk gets there. Only forwards: a
   * polygon met later cannot begin earlier.
   */
  const walk = (a: Node, b: Node, met: Set<number>): boolean => {
    const todo: number[] = [];
    const visit = (p: number, from: number, to: number): void => {
      const part = inside(p, a.x, a.z, b.x, b.z);
      if (met.has(p) || !part || part[0] > to + 1e-7 || part[1] < from - 1e-7 || part[0] < from - 1e-7) return;
      met.add(p);
      todo.push(p);
    };
    for (const p of a.polygons) visit(p, 0, 0);
    let reached = false;
    const last = new Set(b.polygons);
    while (todo.length > 0) {
      const p = todo.pop()!;
      const part = inside(p, a.x, a.z, b.x, b.z)!;
      if (part[1] >= 1 - 1e-7 && last.has(p)) reached = true;
      for (const q of around[p]) visit(q, part[0], part[1]);
    }
    return reached;
  };
  /**
   * The weighed length from a to b, or Infinity when the segment is not on open floor all the way. A polygon counts
   * only when walks from both ends meet it: along a closed edge, one walk alone also gets the floor on the far side,
   * which leads to the other side of the end.
   */
  const cost = (a: Node, b: Node): number => {
    const ahead = new Set<number>(), back = new Set<number>();
    if (!walk(a, b, ahead) || !walk(b, a, back)) return Infinity;
    const parts: [number, number, number][] = [];
    for (const p of ahead) if (back.has(p)) parts.push([...inside(p, a.x, a.z, b.x, b.z)!, weight(p)]);
    const cuts = [...new Set([0, 1, ...parts.flatMap(([t0, t1]) => [t0, t1])])].sort((p, q) => p - q);
    let sum = 0;
    for (let i = 1; i < cuts.length; i++) {
      const middle = (cuts[i] + cuts[i - 1]) / 2;
      let w = Infinity;
      for (const [t0, t1, own] of parts) if (middle >= t0 && middle <= t1) w = Math.min(w, own);
      if (w === Infinity) return Infinity;
      sum += (cuts[i] - cuts[i - 1]) * w;
    }
    return sum * Math.hypot(a.x - b.x, a.z - b.z);
  };
  const point = (at: ArrayLike<number>): Node => {
    const x = at[0], z = at[2], list: number[] = [];
    for (let p = 0; p < polygons.length; p++) if (inside(p, x, z, x, z)) list.push(p);
    return { x, z, polygons: list };
  };
  const nodes: Node[] = [];
  for (const [a, fan] of fans) {
    const groups = new Map<number, number[]>();
    for (const p of fan.keys()) groups.set(root(fan, p), [...groups.get(root(fan, p)) ?? [], p]);
    for (const list of groups.values()) {
      // The vertices a path can be told to bend at: where the areas around differ, or a wall juts into the floor.
      let angle = 0, wall = false;
      for (const p of list) {
        const poly = polygons[p], i = poly.indexOf(a), from = poly[(i + 1) % poly.length], to = poly[(i + poly.length - 1) % poly.length];
        angle += Math.abs(Math.atan2(
          (v[from * 3] - v[a * 3]) * (v[to * 3 + 2] - v[a * 3 + 2]) - (v[from * 3 + 2] - v[a * 3 + 2]) * (v[to * 3] - v[a * 3]),
          (v[from * 3] - v[a * 3]) * (v[to * 3] - v[a * 3]) + (v[from * 3 + 2] - v[a * 3 + 2]) * (v[to * 3 + 2] - v[a * 3 + 2]),
        ));
        if (sides.get(key(a, from))?.length !== 2 || sides.get(key(a, to))?.length !== 2) wall = true;
      }
      if (new Set(list.map((p) => areas[p] ?? 0)).size > 1 || (wall && angle > Math.PI + 1e-9)) {
        nodes.push({ x: v[a * 3], z: v[a * 3 + 2], polygons: list });
      }
    }
  }
  for (const [k, both] of sides) {
    if (both.length < 2 || (areas[both[0]] ?? 0) === (areas[both[1]] ?? 0)) continue;
    const [a, b] = ends.get(k)!;
    const n = Math.ceil(Math.hypot(v[b * 3] - v[a * 3], v[b * 3 + 2] - v[a * 3 + 2]) / spec.spacing);
    for (let i = 1; i < n; i++) {
      nodes.push({ x: v[a * 3] + (v[b * 3] - v[a * 3]) * i / n, z: v[a * 3 + 2] + (v[b * 3 + 2] - v[a * 3 + 2]) * i / n, polygons: both });
    }
  }
  const links: [number, number, number][] = (spec.links ?? []).map((link) => {
    nodes.push(point(link.from), point(link.to));
    return [nodes.length - 2, nodes.length - 1, link.cost];
  });
  // A link's end is no place to bend: a path walks to a start only to take the link, and sets out from its end.
  const starts = new Set(links.map((l) => l[0])), outlets = new Set(links.map((l) => l[1]));
  const edges: [number, number][][] = nodes.map(() => []);
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const d = cost(nodes[i], nodes[j]);
      if (d === Infinity) continue;
      if (!starts.has(i) && !outlets.has(j)) edges[i].push([j, d]);
      if (!starts.has(j) && !outlets.has(i)) edges[j].push([i, d]);
    }
  }
  for (const [from, to, price] of links) edges[from].push([to, price]);
  return {
    segment: (a, b) => cost(point(a), point(b)),
    search(start, goal) {
      const from = point(start), to = point(goal);
      let best = cost(from, to);
      const reach = nodes.map((n, i) => outlets.has(i) ? Infinity : cost(from, n)), done = new Set<number>();
      for (;;) {
        let at = -1;
        for (let i = 0; i < nodes.length; i++) if (!done.has(i) && reach[i] < (at < 0 ? Infinity : reach[at])) at = i;
        if (at < 0 || reach[at] >= best) return best;
        done.add(at);
        if (!starts.has(at)) best = Math.min(best, reach[at] + cost(nodes[at], to));
        for (const [j, d] of edges[at]) reach[j] = Math.min(reach[j], reach[at] + d);
      }
    },
  };
}
