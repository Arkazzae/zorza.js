// Flat and extruded meshes from 2D outlines: one outer ring and holes strictly inside it. Load-time code, pure, in
// float64 until the arrays are written: it runs under Node while preparing assets and in the browser while a scene
// is built or edited, never per frame.
//
// The cap is triangulated by ear clipping after each hole is joined to the boundary by a bridge, as D. Eberly
// describes it in "Triangulation by Ear Clipping" (Geometric Tools): holes in order of their rightmost point, a ray
// from that point along +x to the nearest edge, then the visible vertex nearest that ray. Every boundary point is a
// corner of the cap (a point on a straight edge too), so the cap and the walls meet without T-junctions. Cost grows
// with the square of the point count.

import { fail } from '../core/assert.ts';
import { finite, Surface, vec2Of, type Geometry, type Vec2Like } from './primitives.ts';

export interface OutlineOptions {
  /** Rings strictly inside the outer ring, apart from it and from each other: the openings. Default none. */
  holes?: readonly (readonly Vec2Like[])[];
}

export interface ExtrudeOptions extends OutlineOptions {
  /** How far the solid reaches along +z from z = 0; positive (default 1). */
  depth?: number;
}

/** A ring as given, without its closing point: its name in messages and its points' place in the vertex arrays. */
interface Ring {
  readonly name: string;
  readonly first: number;
  readonly count: number;
  /** Twice the signed area: positive when counter-clockwise seen from +z. */
  readonly area2: number;
}

/** A corner of the boundary being clipped. A point can have several, at both ends of a bridge. */
interface Node {
  readonly i: number;
  readonly x: number;
  readonly y: number;
  prev: Node;
  next: Node;
}

/** The points of every ring (outer first, then the holes, each in the given order) and the rings. */
interface Outline {
  readonly x: number[];
  readonly y: number[];
  readonly rings: Ring[];
}

/** Twice the signed area of a, b, c: positive when they turn counter-clockwise. */
function orient(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function readRings(fn: string, outer: readonly Vec2Like[], holes: readonly (readonly Vec2Like[])[] | undefined): Outline {
  if (holes !== undefined && !Array.isArray(holes)) fail(`${fn}: holes is not an array of rings`);
  const x: number[] = [], y: number[] = [], rings: Ring[] = [];
  const add = (name: string, points: readonly Vec2Like[]): void => {
    if (!Array.isArray(points)) fail(`${fn}: ${name} is not an array of 2D points`);
    const pts = points.map((p, i) => vec2Of(`${fn}: ${name}[${i}]`, p));
    let n = pts.length;
    const closed = n > 1 && pts[n - 1][0] === pts[0][0] && pts[n - 1][1] === pts[0][1];
    if (closed) n--;
    if (n < 3) fail(`${fn}: ${name} has ${n} point${n === 1 ? '' : 's'}${closed ? ' besides its closing point' : ''}; a ring needs at least 3`);
    for (let i = 1; i < n; i++) {
      if (pts[i][0] === pts[i - 1][0] && pts[i][1] === pts[i - 1][1]) fail(`${fn}: ${name}[${i}] equals ${name}[${i - 1}]`);
    }
    let area2 = 0;
    for (let i = 0; i < n; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % n];
      area2 += ax * by - bx * ay;
    }
    if (area2 === 0) fail(`${fn}: ${name} encloses no area`);
    rings.push({ name, first: x.length, count: n, area2 });
    for (let i = 0; i < n; i++) { x.push(pts[i][0]); y.push(pts[i][1]); }
  };
  add('outer', outer);
  holes?.forEach((h, k) => add(`holes[${k}]`, h));
  return { x, y, rings };
}

// ---------------------------------------------------------------------------
// Validation: no edge may cross or touch another, holes inside the outer ring and outside each other

interface Edge {
  readonly ring: number;
  /** Position of its first point in its ring. */
  readonly k: number;
  readonly a: number;
  readonly b: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

function validate(fn: string, o: Outline): void {
  const { x, y, rings } = o;
  const label = (e: Edge): string => {
    const r = rings[e.ring];
    return `the edge from ${r.name}[${e.k}] to ${r.name}[${(e.k + 1) % r.count}]`;
  };
  // Neighbouring edges share a point; they overlap only where the ring runs straight back along itself.
  for (const r of rings) {
    for (let k = 0; k < r.count; k++) {
      const p = r.first + (k + r.count - 1) % r.count, s = r.first + k, q = r.first + (k + 1) % r.count;
      if (orient(x[p], y[p], x[s], y[s], x[q], y[q]) === 0 && (x[p] - x[s]) * (x[q] - x[s]) + (y[p] - y[s]) * (y[q] - y[s]) > 0) {
        fail(`${fn}: ${r.name} turns back on itself at ${r.name}[${k}]`);
      }
    }
  }
  const edges: Edge[] = [];
  rings.forEach((r, ring) => {
    for (let k = 0; k < r.count; k++) {
      const a = r.first + k, b = r.first + (k + 1) % r.count;
      edges.push({
        ring, k, a, b, minX: Math.min(x[a], x[b]), maxX: Math.max(x[a], x[b]), minY: Math.min(y[a], y[b]), maxY: Math.max(y[a], y[b]),
      });
    }
  });
  // Sweep along x: only edges whose x ranges overlap can meet.
  edges.sort((e, f) => e.minX - f.minX || e.ring - f.ring || e.k - f.k);
  const on = (p: number, e: Edge): boolean => x[p] >= e.minX && x[p] <= e.maxX && y[p] >= e.minY && y[p] <= e.maxY;
  for (let s = 0; s < edges.length; s++) {
    const e = edges[s];
    for (let t = s + 1; t < edges.length && edges[t].minX <= e.maxX; t++) {
      const f = edges[t];
      if (f.minY > e.maxY || f.maxY < e.minY) continue;
      if (e.ring === f.ring) {
        const n = rings[e.ring].count;
        if ((e.k + 1) % n === f.k || (f.k + 1) % n === e.k) continue;
      }
      const d1 = orient(x[f.a], y[f.a], x[f.b], y[f.b], x[e.a], y[e.a]);
      const d2 = orient(x[f.a], y[f.a], x[f.b], y[f.b], x[e.b], y[e.b]);
      const d3 = orient(x[e.a], y[e.a], x[e.b], y[e.b], x[f.a], y[f.a]);
      const d4 = orient(x[e.a], y[e.a], x[e.b], y[e.b], x[f.b], y[f.b]);
      if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
        fail(`${fn}: ${label(e)} crosses ${label(f)}`);
      }
      if ((d1 === 0 && on(e.a, f)) || (d2 === 0 && on(e.b, f)) || (d3 === 0 && on(f.a, e)) || (d4 === 0 && on(f.b, e))) {
        fail(`${fn}: ${label(e)} touches ${label(f)}`);
      }
    }
  }
  // No two boundaries meet, so a ring lies wholly inside or wholly outside another: one point decides.
  const box = rings.map(r => {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = r.first; i < r.first + r.count; i++) {
      x0 = Math.min(x0, x[i]); x1 = Math.max(x1, x[i]); y0 = Math.min(y0, y[i]); y1 = Math.max(y1, y[i]);
    }
    return [x0, x1, y0, y1];
  });
  const inside = (p: number, r: Ring): boolean => {
    let odd = false;
    for (let k = 0, j = r.count - 1; k < r.count; j = k++) {
      const a = r.first + k, b = r.first + j;
      if ((y[a] > y[p]) !== (y[b] > y[p]) && x[p] < x[a] + (y[p] - y[a]) * (x[b] - x[a]) / (y[b] - y[a])) odd = !odd;
    }
    return odd;
  };
  const within = (h: number, r: number): boolean =>
    box[h][0] >= box[r][0] && box[h][1] <= box[r][1] && box[h][2] >= box[r][2] && box[h][3] <= box[r][3] && inside(rings[h].first, rings[r]);
  for (let h = 1; h < rings.length; h++) {
    if (!within(h, 0)) fail(`${fn}: ${rings[h].name} lies outside outer`);
    for (let g = 1; g < rings.length; g++) {
      if (g !== h && within(h, g)) fail(`${fn}: ${rings[h].name} lies inside ${rings[g].name}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Triangulation

function link(a: Node, b: Node): void { a.next = b; b.prev = a; }

function node(o: Outline, i: number): Node {
  const n = { i, x: o.x[i], y: o.y[i] } as Node;
  n.prev = n; n.next = n;
  return n;
}

/** The ring's points from its first, counter-clockwise (`ccw`) or clockwise seen from +z: positions in the outline. */
function walk(r: Ring, ccw: boolean): number[] {
  const order: number[] = [];
  const forward = (r.area2 > 0) === ccw;
  for (let k = 0; k < r.count; k++) order.push(r.first + (forward ? k : (r.count - k) % r.count));
  return order;
}

const same = (a: Node, b: Node): boolean => a.x === b.x && a.y === b.y;

/** p in the triangle a, b, c (either winding) or on its sides. */
function inTriangle(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, p: Node): boolean {
  const d1 = orient(ax, ay, bx, by, p.x, p.y), d2 = orient(bx, by, cx, cy, p.x, p.y), d3 = orient(cx, cy, ax, ay, p.x, p.y);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

/**
 * The boundary corner a hole's rightmost point m sees, to join the hole there. The ray from m along +x meets the
 * nearest edge at i; of that edge, the end further along the ray, unless another corner inside the triangle m, i
 * and that end lies nearer the ray's direction (then it hides the end, and is itself visible).
 */
function bridgeEnd(fn: string, start: Node, m: Node): Node {
  // Just right of m is solid, so the ray first leaves the solid, through an edge running up (the solid on its
  // left) or through a corner where one does.
  let hitX = Infinity, edge: Node | null = null;
  let a = start;
  do {
    const b = a.next;
    if (a.y < b.y && a.y <= m.y && m.y <= b.y) {
      const x = m.y === a.y ? a.x : m.y === b.y ? b.x : a.x + (m.y - a.y) * (b.x - a.x) / (b.y - a.y);
      if (x > m.x && x < hitX) { hitX = x; edge = a; }
    }
    a = b;
  } while (a !== start);
  if (edge === null) return fail(`${fn}: no edge to the right of a hole (the outline passed validation, so this is a bug)`);
  const e0 = edge, e1 = edge.next;
  let best = e0.y === m.y && e0.x === hitX ? e0 : e1.y === m.y && e1.x === hitX ? e1 : e0.x >= e1.x ? e0 : e1;
  if (best.y !== m.y) {
    let bestTan = Math.abs(best.y - m.y) / (best.x - m.x), bestDx = best.x - m.x;
    const end = best;
    let p = start;
    do {
      if (!same(p, end) && p.x > m.x && inTriangle(m.x, m.y, hitX, m.y, end.x, end.y, p)) {
        const dx = p.x - m.x, tan = Math.abs(p.y - m.y) / dx;
        if (tan < bestTan || (tan === bestTan && dx < bestDx)) { best = p; bestTan = tan; bestDx = dx; }
      }
      p = p.next;
    } while (p !== start);
  }
  // A point reached twice (both ends of an earlier bridge) has a corner per side: take the one m lies in.
  let p = start;
  do {
    if (same(p, best)) {
      const a1 = orient(p.prev.x, p.prev.y, p.x, p.y, m.x, m.y), a2 = orient(p.x, p.y, p.next.x, p.next.y, m.x, m.y);
      const convex = orient(p.prev.x, p.prev.y, p.x, p.y, p.next.x, p.next.y) >= 0;
      if (convex ? a1 > 0 && a2 > 0 : a1 > 0 || a2 > 0) return p;
    }
    p = p.next;
  } while (p !== start);
  return best;
}

/** No other corner in the triangle prev, n, next or on its sides (copies of its own corners aside). */
function isEar(n: Node): boolean {
  const a = n.prev, c = n.next;
  if (orient(a.x, a.y, n.x, n.y, c.x, c.y) <= 0) return false;
  const x0 = Math.min(a.x, n.x, c.x), x1 = Math.max(a.x, n.x, c.x), y0 = Math.min(a.y, n.y, c.y), y1 = Math.max(a.y, n.y, c.y);
  for (let p = c.next; p !== a; p = p.next) {
    if (p.x < x0 || p.x > x1 || p.y < y0 || p.y > y1 || same(p, a) || same(p, n) || same(p, c)) continue;
    if (inTriangle(a.x, a.y, n.x, n.y, c.x, c.y, p)) return false;
  }
  return true;
}

/** Counter-clockwise triangles (three outline positions each) covering the outer ring minus the holes. */
function triangulate(fn: string, o: Outline): number[] {
  const { rings } = o;
  // The outer ring counter-clockwise, each hole clockwise: the solid always on the left.
  let start: Node | null = null, count = 0;
  for (const i of walk(rings[0], true)) {
    const n = node(o, i);
    if (start === null) start = n; else link(start.prev, n);
    link(n, start);
    count++;
  }
  if (start === null) return [];
  const holes = rings.slice(1).map(r => {
    const order = walk(r, false);
    let m = 0;
    for (let k = 1; k < order.length; k++) {
      const p = order[k], q = order[m];
      if (o.x[p] > o.x[q] || (o.x[p] === o.x[q] && o.y[p] < o.y[q])) m = k;
    }
    return { order, m, x: o.x[order[m]] };
  });
  holes.sort((g, h) => h.x - g.x);
  for (const h of holes) {
    const m = node(o, h.order[h.m]);
    const p = bridgeEnd(fn, start, m);
    // p, m, the hole round to m again, a copy of m, a copy of p, then on from p as before.
    const after = p.next;
    link(p, m);
    let last = m;
    for (let k = 1; k < h.order.length; k++) {
      const n = node(o, h.order[(h.m + k) % h.order.length]);
      link(last, n);
      last = n;
    }
    const m2 = node(o, m.i), p2 = node(o, p.i);
    link(last, m2); link(m2, p2); link(p2, after);
    count += h.order.length + 2;
  }
  const out: number[] = [];
  let n = start, stall = 0;
  while (count > 3) {
    if (isEar(n)) {
      out.push(n.prev.i, n.i, n.next.i);
      link(n.prev, n.next);
      n = n.next;
      count--;
      stall = 0;
      continue;
    }
    n = n.next;
    if (++stall < count) continue;
    // A full lap without an ear: only rounding gets here. Drop a corner without area, else clip a convex one.
    let pick: Node | null = null, p = n;
    do {
      const turn = orient(p.prev.x, p.prev.y, p.x, p.y, p.next.x, p.next.y);
      if (turn === 0) { pick = p; break; }
      if (turn > 0 && pick === null) pick = p;
      p = p.next;
    } while (p !== n);
    pick ??= n;
    if (orient(pick.prev.x, pick.prev.y, pick.x, pick.y, pick.next.x, pick.next.y) > 0) out.push(pick.prev.i, pick.i, pick.next.i);
    link(pick.prev, pick.next);
    n = pick.next;
    count--;
    stall = 0;
  }
  if (orient(n.prev.x, n.prev.y, n.x, n.y, n.next.x, n.next.y) > 0) out.push(n.prev.i, n.i, n.next.i);
  return out;
}

// ---------------------------------------------------------------------------
// Public builders

/**
 * A flat mesh in the xy plane facing +z, covering the `outer` ring minus `holes`. A ring is three or more points,
 * clockwise or counter-clockwise, with or without a closing point equal to its first; the outer ring and each hole
 * must be simple (no edge crossing or touching another, none turning straight back), the holes strictly inside the
 * outer ring and outside each other. Anything else fails with an EngineError naming the ring and its point.
 *
 * One vertex per point: the outer ring's, then each hole's, in the given order (a closing point left out), so
 * vertex k is the k-th point given. The triangles are counter-clockwise seen from +z, n + 2h − 2 of them for n
 * points and h holes, every point a corner. uv is the point in world units, (x, y) with v flipped as on the
 * primitives (so (x, 1 − y)): an image sits upright seen from +z and repeats every unit. No groups (one material).
 */
export function outline(outer: readonly Vec2Like[], options: OutlineOptions = {}): Geometry {
  const fn = 'outline';
  const o = readRings(fn, outer, options.holes);
  validate(fn, o);
  const triangles = triangulate(fn, o);
  const mesh = new Surface();
  for (let i = 0; i < o.x.length; i++) mesh.vertex([o.x[i], o.y[i], 0], [0, 0, 1], o.x[i], o.y[i]);
  for (const i of triangles) mesh.indices.push(i);
  return mesh.finish();
}

/**
 * The outline (see `outline`) extruded straight along +z from z = 0 to z = `depth`: a closed solid. Group 0 holds
 * both caps, the front (z = depth, facing +z) then the back (z = 0, facing −z); group 1 the walls round every
 * ring, facing out of the solid on the outer ring and into the opening on each hole.
 *
 * Vertices: the front cap's (as `outline`'s, at z = depth), the back cap's in the same order, then four per wall
 * edge (its start and end at z = 0, then at z = depth), each ring in turn from its first point, outer counter-
 * clockwise and holes clockwise seen from +z. Each wall edge has its own vertices, so the edges between walls are
 * sharp. Both caps take `outline`'s uv; a wall has u the distance along its ring from the first point and v from
 * its z (flipped, 1 − z), so an image stands upright seen from outside the wall.
 */
export function extrude(outer: readonly Vec2Like[], options: ExtrudeOptions = {}): Geometry {
  const fn = 'extrude';
  const { holes, depth = 1 } = options;
  finite(fn, 'depth', depth);
  if (depth <= 0) fail(`${fn}: depth is ${depth}; it needs to be positive`);
  const o = readRings(fn, outer, holes);
  validate(fn, o);
  const triangles = triangulate(fn, o);
  const n = o.x.length;
  const mesh = new Surface();
  for (let i = 0; i < n; i++) mesh.vertex([o.x[i], o.y[i], depth], [0, 0, 1], o.x[i], o.y[i]);
  for (let i = 0; i < n; i++) mesh.vertex([o.x[i], o.y[i], 0], [0, 0, -1], o.x[i], o.y[i]);
  for (const i of triangles) mesh.indices.push(i);
  for (let t = 0; t < triangles.length; t += 3) mesh.indices.push(n + triangles[t], n + triangles[t + 2], n + triangles[t + 1]);
  mesh.group(0, 0);
  const walls = mesh.indices.length;
  o.rings.forEach((r, k) => {
    const order = walk(r, k === 0);
    let u = 0;
    for (let e = 0; e < order.length; e++) {
      const a = order[e], b = order[(e + 1) % order.length];
      const ax = o.x[a], ay = o.y[a], bx = o.x[b], by = o.y[b];
      const length = Math.hypot(bx - ax, by - ay);
      // The edge's right-hand side: away from the solid on both kinds of ring.
      const nx = (by - ay) / length, ny = (ax - bx) / length;
      const first = mesh.positions.length / 3;
      mesh.vertex([ax, ay, 0], [nx, ny, 0], u, 0);
      mesh.vertex([bx, by, 0], [nx, ny, 0], u + length, 0);
      mesh.vertex([ax, ay, depth], [nx, ny, 0], u, depth);
      mesh.vertex([bx, by, depth], [nx, ny, 0], u + length, depth);
      mesh.indices.push(first, first + 1, first + 3, first, first + 3, first + 2);
      u += length;
    }
  });
  mesh.group(1, walls);
  return mesh.finish();
}
