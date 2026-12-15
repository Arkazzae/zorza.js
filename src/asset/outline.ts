// Flat and extruded meshes from 2D outlines: one outer ring and holes strictly inside it. Load-time code, pure, in
// float64 until the arrays are written: it runs under Node while preparing assets and in the browser while a scene
// is built or edited, never per frame.
//
// The cap is triangulated by ear clipping after each hole is joined to the boundary by a bridge, as D. Eberly
// describes it in "Triangulation by Ear Clipping" (Geometric Tools): holes in order of their rightmost point, a ray
// from that point along +x to the nearest edge, then the visible vertex nearest that ray. Every boundary point is a
// corner of the cap (a point on a straight edge too), so the cap and the walls meet without T-junctions. Cost grows
// with the square of the point count.
//
// extrude takes three.js's ExtrudeGeometry options: steps, a bevel and a path. The bevel is three's: a quarter
// ellipse sampled at bevelSegments + 1 rows, from the cap's rim (the outline moved out by bevelOffset, bevelThickness
// past the end) to the walls (moved out by bevelSize + bevelOffset, at the end). Moving out is along each corner's
// mitre, so the edges beside a corner of a right angle or wider move by exactly the offset; a sharper corner moves √2
// times the offset along its bisector, as three's does. A path places the outline's x along the frames' normal and y
// along their binormal, the frames the tube computes (curves.ts).

import { fail } from '../core/assert.ts';
import { curveFrames, type Curve, type CurveFrames } from './curves.ts';
import { count, finite, Surface, vec2Of, type Geometry, type Vec2Like } from './primitives.ts';

/** Sampled rings and objects that provide their own sampling, including Path and Shape. */
export type RingInput = readonly Vec2Like[] | { getPoints(divisions: number): readonly Vec2Like[] };
export type OutlineInput = RingInput | { extractPoints(divisions: number): { shape: readonly Vec2Like[]; holes: readonly (readonly Vec2Like[])[] } };

export interface OutlineOptions {
  /** Samples per Bézier segment. Arcs take twice as many. Default 12. */
  curveSegments?: number;
  /** Rings strictly inside the outer ring, apart from it and from each other: the openings. Default none. */
  holes?: readonly RingInput[];
}

export interface ExtrudeOptions extends OutlineOptions {
  /** How far the solid reaches along +z from z = 0; positive (default 1). Leave it out with `extrudePath`. */
  depth?: number;
  /** Bands the walls are cut into along the extrusion, at least 1 (default 1, three.js's). */
  steps?: number;
  /** Bevel the rims of both caps (default false; three.js's default is true). The other bevel options need it. */
  bevelEnabled?: boolean;
  /** How far the bevel reaches past each end; positive (default 0.2, three.js's). */
  bevelThickness?: number;
  /** How far out the walls are moved from the outline (default bevelThickness − 0.1, three.js's); may be negative. */
  bevelSize?: number;
  /** How far out the caps are moved from the outline (default 0); may be negative. */
  bevelOffset?: number;
  /** Bands of the bevel, at least 1 (default 3, three.js's). */
  bevelSegments?: number;
  /**
   * A curve to extrude along in place of +z: any object with getPoint(t), as the tube takes. The outline's x runs
   * along the frames' normal and y along their binormal, `steps` rows at equal distances along it; its length takes
   * the place of `depth`. A bevel reaches past its ends along its tangent there (three.js bevels no path).
   */
  extrudePath?: Curve;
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

function readRings(fn: string, outer: OutlineInput, { holes, curveSegments = 12 }: OutlineOptions): Outline {
  const divisions = count(fn, 'curveSegments', curveSegments);
  const sample = (ring: RingInput): readonly Vec2Like[] =>
    ring && typeof ring === 'object' && 'getPoints' in ring && typeof ring.getPoints === 'function'
      ? ring.getPoints(divisions) : ring as readonly Vec2Like[];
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
  if (outer && typeof outer === 'object' && 'extractPoints' in outer && typeof outer.extractPoints === 'function') {
    const sampled = outer.extractPoints(divisions);
    if (!sampled || !Array.isArray(sampled.holes)) fail(`${fn}: extractPoints must return a shape and its array of holes`);
    add('outer', sampled.shape);
    sampled.holes.forEach((h, i) => add(`holes[${i}]`, h));
  } else add('outer', sample(outer as RingInput));
  holes?.forEach(h => add(`holes[${rings.length - 1}]`, sample(h)));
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
  const met = meeting(o);
  if (met !== null) {
    if (met.cross) fail(`${fn}: ${label(met.e)} crosses ${label(met.f)}`);
    fail(`${fn}: ${label(met.e)} touches ${label(met.f)}`);
  }
  const out = misplaced(o);
  if (out !== null) {
    if (out.g === 0) fail(`${fn}: ${rings[out.h].name} lies outside outer`);
    fail(`${fn}: ${rings[out.h].name} lies inside ${rings[out.g].name}`);
  }
}

/** The first two edges, not neighbours, that cross (`cross`) or touch, in sweep order; null when no two meet. */
function meeting(o: Outline): { e: Edge; f: Edge; cross: boolean } | null {
  const { x, y, rings } = o;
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
      if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return { e, f, cross: true };
      if ((d1 === 0 && on(e.a, f)) || (d2 === 0 && on(e.b, f)) || (d3 === 0 && on(f.a, e)) || (d4 === 0 && on(f.b, e))) return { e, f, cross: false };
    }
  }
  return null;
}

/**
 * The first hole out of place, h, with g 0 when it is not inside the outer ring, else the hole it lies in; null when
 * every hole is in place. No two boundaries meet (meeting), so a ring lies wholly inside or wholly outside another:
 * one point decides.
 */
function misplaced(o: Outline): { h: number; g: number } | null {
  const { x, y, rings } = o;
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
    if (!within(h, 0)) return { h, g: 0 };
    for (let g = 1; g < rings.length; g++) {
      if (g !== h && within(h, g)) return { h, g };
    }
  }
  return null;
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
// Bevel: rings moved out along their corners' mitres

/**
 * Per point, how its corner moves for an offset of 1 away from the solid (x, y each): the edges beside it move by 1
 * where the corner is a right angle or wider; a sharper corner moves √2 along its bisector, as three.js's does.
 */
function mitres(o: Outline): Float64Array {
  const { x, y, rings } = o;
  const m = new Float64Array(x.length * 2);
  rings.forEach((r, k) => {
    // The right of an edge faces away from the solid where the solid is on its left: outer counter-clockwise,
    // holes clockwise.
    const side = (k === 0) === (r.area2 > 0) ? 1 : -1;
    for (let j = 0; j < r.count; j++) {
      const p = r.first + (j + r.count - 1) % r.count, i = r.first + j, q = r.first + (j + 1) % r.count;
      const l1 = Math.hypot(x[i] - x[p], y[i] - y[p]), l2 = Math.hypot(x[q] - x[i], y[q] - y[i]);
      const ax = side * (y[i] - y[p]) / l1, ay = side * (x[p] - x[i]) / l1;
      const bx = side * (y[q] - y[i]) / l2, by = side * (x[i] - x[q]) / l2;
      // Use the bisector length directly. At an acute tip 1 + a · b can round to zero even with a nonzero bisector.
      const vx = ax + bx, vy = ay + by, bisector = Math.hypot(vx, vy);
      if (bisector === 0) fail(`extrude: bevel direction at ${r.name}[${j}] is not representable`);
      const distance = Math.min(2 / bisector, Math.SQRT2);
      m[2 * i] = distance * (vx / bisector);
      m[2 * i + 1] = distance * (vy / bisector);
    }
  });
  return m;
}

/** The outline with every point moved by `d` along its mitre: the same rings, their area again. */
function offsetBy(o: Outline, m: Float64Array, d: number): Outline {
  const x = o.x.map((v, i) => v + d * m[2 * i]), y = o.y.map((v, i) => v + d * m[2 * i + 1]);
  const rings = o.rings.map(r => {
    let area2 = 0;
    for (let k = 0; k < r.count; k++) {
      const a = r.first + k, b = r.first + (k + 1) % r.count;
      area2 += x[a] * y[b] - x[b] * y[a];
    }
    return { ...r, area2 };
  });
  return { x, y, rings };
}

/**
 * A ring moved by `d` for the bevel must still make an outline: every edge pointing the way it did, no two edges
 * meeting, the holes in place. Checked at the caps' offset and at the walls'; the rows between lie between them.
 */
function checkBevel(fn: string, o: Outline, s: Outline, d: number): void {
  for (const r of o.rings) {
    for (let k = 0; k < r.count; k++) {
      const a = r.first + k, b = r.first + (k + 1) % r.count;
      if ((o.x[b] - o.x[a]) * (s.x[b] - s.x[a]) + (o.y[b] - o.y[a]) * (s.y[b] - s.y[a]) <= 0) {
        fail(`${fn}: offset by ${d} for the bevel, the edge from ${r.name}[${k}] to ${r.name}[${(k + 1) % r.count}] turns round; the bevel is too wide for it`);
      }
    }
  }
  const met = meeting(s);
  if (met !== null) {
    const p = s.rings[met.e.ring], q = s.rings[met.f.ring];
    fail(`${fn}: offset by ${d} for the bevel, the edge from ${p.name}[${met.e.k}] to ${p.name}[${(met.e.k + 1) % p.count}] meets the edge from ${q.name}[${met.f.k}] to ${q.name}[${(met.f.k + 1) % q.count}]`);
  }
  const out = misplaced(s);
  if (out !== null) fail(`${fn}: offset by ${d} for the bevel, ${s.rings[out.h].name} no longer lies inside outer and outside the other holes`);
}

/** A row of vertices along every wall strip, from the back cap's rim to the front cap's. */
interface Row {
  /** The ring at this row. */
  readonly x: readonly number[];
  readonly y: readonly number[];
  /** Straight: its z. Along a path: its frame and how far past it along the tangent. */
  readonly z: number;
  readonly frame: number;
  readonly past: number;
  /** Its normal: `out` times the edge's outward normal plus `up` along the extrusion. */
  readonly out: number;
  readonly up: number;
  /** Its v before the flip: the distance along the walls from the back end of the walls. */
  readonly v: number;
  /** Whether quads join it to the row before (not across a seam). */
  readonly join: boolean;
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
export function outline(outer: OutlineInput, options: OutlineOptions = {}): Geometry {
  const fn = 'outline';
  const o = readRings(fn, outer, options);
  validate(fn, o);
  const triangles = triangulate(fn, o);
  const mesh = new Surface();
  for (let i = 0; i < o.x.length; i++) mesh.vertex([o.x[i], o.y[i], 0], [0, 0, 1], o.x[i], o.y[i]);
  for (const i of triangles) mesh.indices.push(i);
  return mesh.finish();
}


/**
 * The outline (see `outline`) extruded into a closed solid: straight along +z from z = 0 to z = `depth`, or along
 * `extrudePath`, in `steps` bands, with a bevel round both caps when `bevelEnabled` (three.js's ExtrudeGeometry
 * options; see the file's head). Group 0 holds both caps, the front (at the end: z = depth plus the bevel's
 * thickness, facing +z or along the path) then the back (at the start, facing back); group 1 the walls and the
 * bevel round every ring, facing out of the solid on the outer ring and into the opening on each hole.
 *
 * Vertices: the front cap's (one per point, as `outline`'s), the back cap's in the same order, then a strip per wall
 * edge, each ring in turn from its first point, outer counter-clockwise and holes clockwise seen from +z: rows of
 * two vertices (the edge's start and end) from the back to the front, the back bevel's segments + 1 rows, the walls'
 * steps + 1 and the front bevel's segments + 1. Each edge has its own vertices, so the edges between walls are
 * sharp, and the seams between a bevel and the walls have two rows, so they are sharp too; inside a bevel a row's
 * normal is the mean of the two bands beside it. Both caps take `outline`'s uv (of the ring the caps are made of);
 * a strip has u the distance along its ring (as moved for the walls) from the first point and v the distance along
 * the walls and bevels from the back end of the walls (flipped, 1 − v), so an image stands upright seen from outside.
 * Without a bevel, steps or path the mesh is the one 0.7.1 made.
 */
export function extrude(outer: OutlineInput, options: ExtrudeOptions = {}): Geometry {
  const fn = 'extrude';
  const { depth = 1, extrudePath: path, bevelEnabled } = options;
  finite(fn, 'depth', depth);
  if (depth <= 0) fail(`${fn}: depth is ${depth}; it needs to be positive`);
  const steps = count(fn, 'steps', options.steps ?? 1);
  if (path !== undefined) {
    if (!path || typeof path.getPoint !== 'function') fail(`${fn}: extrudePath is not a curve (an object with getPoint(t))`);
    if (options.depth !== undefined) fail(`${fn}: depth and extrudePath are both given; the path sets the length, so leave depth out`);
  }
  if (bevelEnabled !== undefined && bevelEnabled !== true && bevelEnabled !== false) fail(`${fn}: bevelEnabled is ${bevelEnabled}, not true or false`);
  if (bevelEnabled === undefined && (options.bevelThickness !== undefined || options.bevelSize !== undefined
    || options.bevelOffset !== undefined || options.bevelSegments !== undefined)) {
    fail(`${fn}: bevel options need bevelEnabled: true (unlike three.js, extrude bevels only when asked)`);
  }
  let thickness = 0, size = 0, offset = 0, segments = 0;
  if (bevelEnabled === true) {
    thickness = finite(fn, 'bevelThickness', options.bevelThickness ?? 0.2);
    if (thickness <= 0) fail(`${fn}: bevelThickness is ${thickness}; it needs to be positive`);
    size = finite(fn, 'bevelSize', options.bevelSize ?? thickness - 0.1);
    offset = finite(fn, 'bevelOffset', options.bevelOffset ?? 0);
    segments = count(fn, 'bevelSegments', options.bevelSegments ?? 3);
  }
  const o = readRings(fn, outer, options);
  validate(fn, o);

  let frames: CurveFrames | null = null, length = depth;
  if (path !== undefined) {
    frames = curveFrames(path, steps, false);
    length = frames.length;
    if (!(length > 0)) fail(`${fn}: extrudePath has no length`);
    frames.tangents.forEach((t, s) => {
      if (!(t[0] * t[0] + t[1] * t[1] + t[2] * t[2] > 0.5)) fail(`${fn}: extrudePath has no direction at step ${s} of ${steps}`);
    });
  }

  // The caps' ring (moved out by bevelOffset), the walls' (by bevelSize + bevelOffset) and the bevel's profile from
  // the cap's rim (k = 0) to the walls (k = segments): how far out (along), how far past the end (past), the
  // normal in (out, up) and the distance along the profile from the walls.
  let cap = o, body = o, mitre: Float64Array | null = null;
  const along: number[] = [], past: number[] = [], normal: [number, number][] = [], arc: number[] = [];
  if (segments > 0) {
    mitre = mitres(o);
    const capD = offset, bodyD = size + offset;
    if (capD !== 0) { cap = offsetBy(o, mitre, capD); checkBevel(fn, o, cap, capD); }
    if (bodyD === capD) body = cap;
    else if (bodyD !== 0) { body = offsetBy(o, mitre, bodyD); checkBevel(fn, o, body, bodyD); }
    for (let k = 0; k <= segments; k++) {
      const a = (k / segments) * Math.PI / 2;
      along.push(k === 0 ? capD : k === segments ? bodyD : size * Math.sin(a) + offset);
      past.push(k === 0 ? thickness : k === segments ? 0 : thickness * Math.cos(a));
    }
    const facets = Array.from({ length: segments }, (_, k) => {
      const u = past[k] - past[k + 1], w = along[k + 1] - along[k], l = Math.hypot(u, w);
      return [u / l, w / l] as const;
    });
    for (let k = 0; k <= segments; k++) {
      if (k === 0 || k === segments) {
        const f = facets[Math.min(k, segments - 1)];
        normal.push([f[0], f[1]]);
        continue;
      }
      const u = facets[k - 1][0] + facets[k][0], w = facets[k - 1][1] + facets[k][1], l = Math.hypot(u, w);
      normal.push([u / l, w / l]);
    }
    arc[segments] = 0;
    for (let k = segments - 1; k >= 0; k--) arc[k] = arc[k + 1] + Math.hypot(along[k + 1] - along[k], past[k] - past[k + 1]);
  }
  const triangles = triangulate(fn, cap);

  const ringAt: { x: readonly number[]; y: readonly number[] }[] = along.map(d => {
    if (d === along[0]) return cap;
    if (d === along[segments]) return body;
    return { x: o.x.map((v, i) => v + d * mitre![2 * i]), y: o.y.map((v, i) => v + d * mitre![2 * i + 1]) };
  });
  const rows: Row[] = [];
  for (let k = 0; k <= segments && segments > 0; k++) {
    rows.push({ x: ringAt[k].x, y: ringAt[k].y, z: 0 - past[k], frame: 0, past: 0 - past[k], out: normal[k][0], up: 0 - normal[k][1], v: 0 - arc[k], join: k > 0 });
  }
  for (let s = 0; s <= steps; s++) {
    rows.push({ x: body.x, y: body.y, z: depth * (s / steps), frame: s, past: 0, out: 1, up: 0, v: length * (s / steps), join: s > 0 });
  }
  for (let k = segments; k >= 0 && segments > 0; k--) {
    rows.push({ x: ringAt[k].x, y: ringAt[k].y, z: depth + past[k], frame: steps, past: past[k], out: normal[k][0], up: normal[k][1], v: length + arc[k], join: k < segments });
  }

  const n = o.x.length;
  const joins = rows.reduce((sum, r) => sum + Number(r.join), 0);
  const vertices = 2 * n + 2 * n * rows.length;
  const positions = new Float32Array(vertices * 3), normals = new Float32Array(vertices * 3), uvs = new Float32Array(vertices * 2);
  const indices = new Uint32Array(2 * triangles.length + 6 * n * joins);
  let p = 0, q = 0;
  /** Writes a vertex: (x, y) of the outline at frame f and `ahead` along it, normal (nx, ny) in the outline plus nz along it. */
  const put = (x: number, y: number, z: number, f: number, ahead: number, nx: number, ny: number, nz: number, u: number, v: number): void => {
    if (frames === null) {
      positions[p * 3] = x; positions[p * 3 + 1] = y; positions[p * 3 + 2] = z;
      normals[p * 3] = nx; normals[p * 3 + 1] = ny; normals[p * 3 + 2] = nz;
    } else {
      const c = frames.points[f], N = frames.normals[f], B = frames.binormals[f], T = frames.tangents[f];
      for (let k = 0; k < 3; k++) {
        positions[p * 3 + k] = c[k] + x * N[k] + y * B[k] + ahead * T[k];
        normals[p * 3 + k] = nx * N[k] + ny * B[k] + nz * T[k];
      }
    }
    uvs[p * 2] = u;
    uvs[p * 2 + 1] = 1 - Math.fround(v);
    p++;
  };
  for (let i = 0; i < n; i++) put(cap.x[i], cap.y[i], depth + thickness, steps, thickness, 0, 0, 1, cap.x[i], cap.y[i]);
  for (let i = 0; i < n; i++) put(cap.x[i], cap.y[i], 0 - thickness, 0, 0 - thickness, 0, 0, -1, cap.x[i], cap.y[i]);
  for (const i of triangles) indices[q++] = i;
  for (let t = 0; t < triangles.length; t += 3) {
    indices[q++] = n + triangles[t]; indices[q++] = n + triangles[t + 2]; indices[q++] = n + triangles[t + 1];
  }
  const capCount = q;
  o.rings.forEach((r, k) => {
    const order = walk(r, k === 0);
    let u = 0;
    for (let e = 0; e < order.length; e++) {
      const a = order[e], b = order[(e + 1) % order.length];
      const ax = body.x[a], ay = body.y[a], bx = body.x[b], by = body.y[b];
      const length = Math.hypot(bx - ax, by - ay);
      // The edge's right-hand side: away from the solid on both kinds of ring.
      const nx = (by - ay) / length, ny = (ax - bx) / length;
      for (const row of rows) {
        if (row.join) {
          indices[q++] = p - 2; indices[q++] = p - 1; indices[q++] = p + 1;
          indices[q++] = p - 2; indices[q++] = p + 1; indices[q++] = p;
        }
        put(row.x[a], row.y[a], row.z, row.frame, row.past, row.out * nx, row.out * ny, row.up, u, row.v);
        put(row.x[b], row.y[b], row.z, row.frame, row.past, row.out * nx, row.out * ny, row.up, u + length, row.v);
      }
      u += length;
    }
  });
  return {
    positions, normals, uvs, indices,
    groups: [{ start: 0, count: capCount, materialIndex: 0 }, { start: capCount, count: q - capCount, materialIndex: 1 }],
  };
}
