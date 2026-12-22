// Meshes and reference solvers for the route-finding tests and measurements. Nothing here uses the code under test
// beyond the mesh data form.
import type { NavMeshData } from '../../examples/route-finding-experiment/nav-mesh.ts';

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

export interface Portal { readonly a: number; readonly b: number; readonly p: number; readonly q: number }

/** Every edge two polygons of the data share, found from the data alone. */
export function sharedEdges(data: NavMeshData): Portal[] {
  const seen = new Map<string, { a: number; b: number; p: number }>(), out: Portal[] = [];
  for (let p = 0; p < data.polygons.length; p++) {
    const poly = data.polygons[p];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length], key = a < b ? `${a},${b}` : `${b},${a}`;
      const first = seen.get(key);
      if (first) out.push({ a: first.a, b: first.b, p: first.p, q: p });
      else seen.set(key, { a, b, p });
    }
  }
  return out;
}

/** Plain O(n²) Dijkstra over the portal midpoints: the length from start to goal through the two polygons, or Infinity. */
export function dijkstraCost(data: NavMeshData, portals: readonly Portal[], start: ArrayLike<number>, startPolygon: number, goal: ArrayLike<number>, goalPolygon: number): number {
  if (startPolygon === goalPolygon) return Math.hypot(goal[0] - start[0], goal[2] - start[2]);
  const v = data.vertices, n = portals.length;
  const mx = portals.map((e) => (v[e.a * 3] + v[e.b * 3]) / 2), mz = portals.map((e) => (v[e.a * 3 + 2] + v[e.b * 3 + 2]) / 2);
  const around: number[][] = data.polygons.length ? Array.from({ length: data.polygons.length }, () => []) : [];
  portals.forEach((e, i) => { around[e.p].push(i); around[e.q].push(i); });
  const g = new Float64Array(n).fill(Infinity), done = new Uint8Array(n);
  for (const i of around[startPolygon]) g[i] = Math.hypot(mx[i] - start[0], mz[i] - start[2]);
  let best = Infinity;
  for (;;) {
    let at = -1;
    for (let i = 0; i < n; i++) if (!done[i] && g[i] < (at < 0 ? Infinity : g[at])) at = i;
    if (at < 0 || g[at] >= best) return best;
    done[at] = 1;
    if (portals[at].p === goalPolygon || portals[at].q === goalPolygon) best = Math.min(best, g[at] + Math.hypot(goal[0] - mx[at], goal[2] - mz[at]));
    for (const poly of [portals[at].p, portals[at].q]) {
      for (const j of around[poly]) g[j] = Math.min(g[j], g[at] + Math.hypot(mx[j] - mx[at], mz[j] - mz[at]));
    }
  }
}

function segmentsMeet(ax: number, az: number, bx: number, bz: number, cx: number, cz: number, dx: number, dz: number): boolean {
  const turn = (ox: number, oz: number, px: number, pz: number, qx: number, qz: number): number => {
    const c = (px - ox) * (qz - oz) - (pz - oz) * (qx - ox);
    return Math.abs(c) < 1e-9 ? 0 : Math.sign(c);
  };
  const d1 = turn(ax, az, bx, bz, cx, cz), d2 = turn(ax, az, bx, bz, dx, dz);
  const d3 = turn(cx, cz, dx, dz, ax, az), d4 = turn(cx, cz, dx, dz, bx, bz);
  return d1 * d2 <= 0 && d3 * d4 <= 0;
}

/**
 * The shortest path through a corridor of portals (each [ax, az, bx, bz]) by Dijkstra over a visibility graph of the
 * start, the goal and the portal ends: inside a chain of convex polygons, two points see each other when the
 * segment between them meets every portal in between.
 */
export function corridorShortest(start: ArrayLike<number>, goal: ArrayLike<number>, gates: readonly (readonly number[])[]): number {
  const nodes: { x: number; z: number; gate: number }[] = [{ x: start[0], z: start[2], gate: -1 }];
  gates.forEach((g, i) => nodes.push({ x: g[0], z: g[1], gate: i }, { x: g[2], z: g[3], gate: i }));
  nodes.push({ x: goal[0], z: goal[2], gate: gates.length });
  const cost = new Float64Array(nodes.length).fill(Infinity);
  cost[0] = 0;
  // Nodes are ordered along the corridor, so one pass in order is enough: a path never goes back through a portal.
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j];
      let visible = true;
      for (let k = a.gate + 1; k < b.gate && visible; k++) visible = segmentsMeet(a.x, a.z, b.x, b.z, gates[k][0], gates[k][1], gates[k][2], gates[k][3]);
      if (visible) cost[j] = Math.min(cost[j], cost[i] + Math.hypot(b.x - a.x, b.z - a.z));
    }
  }
  return cost[nodes.length - 1];
}

/** The shortest path over a whole unjittered grid mesh, by Dijkstra over the visibility graph of its corners. */
export function gridShortest(w: number, h: number, blocked: Uint8Array, start: ArrayLike<number>, goal: ArrayLike<number>): number {
  const solid = (i: number, j: number): boolean => i < 0 || j < 0 || i >= w || j >= h || blocked[j * w + i] === 1;
  // A segment is clear when it crosses no solid cell's interior, nor runs between two solid cells.
  const clear = (ax: number, az: number, bx: number, bz: number): boolean => {
    const cuts = [0, 1];
    if (bx !== ax) for (let x = Math.ceil(Math.min(ax, bx)); x <= Math.floor(Math.max(ax, bx)); x++) cuts.push((x - ax) / (bx - ax));
    if (bz !== az) for (let z = Math.ceil(Math.min(az, bz)); z <= Math.floor(Math.max(az, bz)); z++) cuts.push((z - az) / (bz - az));
    cuts.sort((p, q) => p - q);
    for (let k = 1; k < cuts.length; k++) {
      if (cuts[k] - cuts[k - 1] < 1e-9) continue;
      const t = (cuts[k] + cuts[k - 1]) / 2, x = ax + (bx - ax) * t, z = az + (bz - az) * t;
      const i = Math.floor(x), j = Math.floor(z), onX = Math.abs(x - Math.round(x)) < 1e-9, onZ = Math.abs(z - Math.round(z)) < 1e-9;
      if (onX ? solid(Math.round(x) - 1, j) && solid(Math.round(x), j) : onZ ? solid(i, Math.round(z) - 1) && solid(i, Math.round(z)) : solid(i, j)) return false;
    }
    return true;
  };
  const xs = [start[0], goal[0]], zs = [start[2], goal[2]];
  for (let j = 0; j <= h; j++) {
    for (let i = 0; i <= w; i++) {
      const n = Number(solid(i - 1, j - 1)) + Number(solid(i, j - 1)) + Number(solid(i - 1, j)) + Number(solid(i, j));
      // A shortest path bends only around the corner of a solid region.
      if (n === 1 || (n === 2 && solid(i - 1, j - 1) === solid(i, j))) { xs.push(i); zs.push(j); }
    }
  }
  const count = xs.length, cost = new Float64Array(count).fill(Infinity), done = new Uint8Array(count);
  cost[0] = 0;
  for (;;) {
    let at = -1;
    for (let i = 0; i < count; i++) if (!done[i] && cost[i] < (at < 0 ? Infinity : cost[at])) at = i;
    if (at < 0) return Infinity;
    if (at === 1) return cost[1];
    done[at] = 1;
    for (let j = 0; j < count; j++) {
      const d = cost[at] + Math.hypot(xs[j] - xs[at], zs[j] - zs[at]);
      if (!done[j] && d < cost[j] && clear(xs[at], zs[at], xs[j], zs[j])) cost[j] = d;
    }
  }
}
