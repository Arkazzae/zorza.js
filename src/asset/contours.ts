// Closed contours, as an SVG path or a glyph draws them, turned into the engine's outline shapes: which contour is an
// outer boundary and which a hole follows from the fill rule (SVG 1.1 § 11.3), by the winding number inside and
// outside each. Contours are taken not to cross one another, as outline and extrude require; two that do stay
// separate shapes unless one holds every point of the other.
//
// Flattening of curves lives here too: recursive halving of a cubic Bézier until both control points lie within the
// tolerance of its chord.

import { fail } from '../core/assert.ts';
import { shape, type OutlineShape } from './shape.ts';

/** How overlapping contours fill (SVG's fill-rule). */
export type FillRule = 'nonzero' | 'evenodd';

export type Point = [number, number];

const MAX_DEPTH = 18;

/** Distance from p to the segment ab: it also catches control points beyond either end. */
function distance(ax: number, ay: number, bx: number, by: number, px: number, py: number): number {
  const x = bx - ax, y = by - ay, u = px - ax, v = py - ay;
  const t = Math.max(0, Math.min(1, (u * x + v * y) / (x * x + y * y || 1)));
  return Math.hypot(u - t * x, v - t * y);
}

/** Appends the flattened cubic from the last point of `out` (not repeated) to (x, y). */
export function flattenCubic(
  out: Point[], c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number, tolerance: number,
): void {
  const [ax, ay] = out[out.length - 1];
  const split = (x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, depth: number): void => {
    if (depth === MAX_DEPTH || (distance(x0, y0, x3, y3, x1, y1) <= tolerance && distance(x0, y0, x3, y3, x2, y2) <= tolerance)) {
      out.push([x3, y3]);
      return;
    }
    const abx = (x0 + x1) / 2, aby = (y0 + y1) / 2, bcx = (x1 + x2) / 2, bcy = (y1 + y2) / 2, cdx = (x2 + x3) / 2, cdy = (y2 + y3) / 2;
    const lx = (abx + bcx) / 2, ly = (aby + bcy) / 2, rx = (bcx + cdx) / 2, ry = (bcy + cdy) / 2;
    const mx = (lx + rx) / 2, my = (ly + ry) / 2;
    split(x0, y0, abx, aby, lx, ly, mx, my, depth + 1);
    split(mx, my, rx, ry, cdx, cdy, x3, y3, depth + 1);
  };
  split(ax, ay, c1x, c1y, c2x, c2y, x, y, 0);
}

/** An axis-aligned box: least x and y, greatest x and y. */
type Box = readonly [number, number, number, number];

interface Ring {
  readonly points: Point[];
  readonly area: number;
  /** What crossing it adds to the winding number: its direction, and that of every contour that lies on it. */
  winding: number;
  readonly box: Box;
  /** Position among the rings, in contour order: it settles ties of equal area. */
  readonly index: number;
  /** Made when the ring is first asked whether it holds a point. */
  bands?: Bands;
}

/** Drops repeated points and spikes that run straight back, which enclose nothing and which extrude refuses. */
function clean(points: readonly Point[]): Point[] {
  const out: Point[] = [];
  const back = (a: Point, b: Point, c: Point): boolean =>
    (b[0] - a[0]) * (c[1] - a[1]) === (b[1] - a[1]) * (c[0] - a[0]) && (a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1]) > 0;
  const same = (a: Point, b: Point): boolean => a[0] === b[0] && a[1] === b[1];
  for (const p of points) {
    while (out.length > 1 && back(out[out.length - 2], out[out.length - 1], p)) out.pop();
    if (out.length === 0 || !same(out[out.length - 1], p)) out.push(p);
  }
  // The same across the closing edge. Points leave the front by moving its index: a shift moves every point after it.
  let first = 0;
  for (let changed = true; changed && out.length - first > 2;) {
    changed = true;
    if (same(out[first], out[out.length - 1]) || back(out[out.length - 2], out[out.length - 1], out[first])) out.pop();
    else if (back(out[out.length - 1], out[first], out[first + 1])) first++;
    else changed = false;
  }
  return first === 0 ? out : out.slice(first);
}

/**
 * What one nesting may cost: an edge looked at for a point, an edge put into a band and a ring compared are a step
 * each. About a second of work, far above what a drawn map asks for.
 */
export const NEST_STEPS = 1 << 28;

/** The steps left, shared by every call that is given the same object. */
export interface NestBudget { steps: number }

function spend(budget: NestBudget, steps: number): void {
  if ((budget.steps -= steps) < 0) {
    fail(`the contours nest too finely: more than ${NEST_STEPS} steps; raise the tolerance for curves, or simplify or split the shapes`);
  }
}

/** A ring's edges (by the index of their first point) listed under each of the equal bands of y they pass through. */
interface Bands {
  /** Band k lists edges[start[k]] up to edges[start[k + 1]]. */
  readonly start: Int32Array;
  readonly edges: Int32Array;
}

const MOST_BANDS = 1 << 16;

/** The band of `y`. It never decreases as y grows, so an edge's two ends bound the bands of every height between. */
function bandAt(box: Box, count: number, y: number): number {
  const k = Math.floor((y - box[1]) / (box[3] - box[1]) * count);
  // A box of no height, or one so tall that the division gives no number, has all in the first band.
  return k > 0 ? Math.min(count - 1, k) : 0;
}

function bandsOf({ points: p, box }: Ring, budget: NestBudget): Bands {
  const n = p.length, low = new Int32Array(n), high = new Int32Array(n);
  let count = Math.min(MOST_BANDS, Math.ceil(n / 8)), total = 0;
  for (;;) {
    spend(budget, n);
    total = 0;
    for (let i = 0; i < n; i++) {
      const a = p[i][1], b = p[i === 0 ? n - 1 : i - 1][1];
      low[i] = bandAt(box, count, Math.min(a, b));
      high[i] = bandAt(box, count, Math.max(a, b));
      total += high[i] - low[i] + 1;
    }
    // Tall edges are in many bands: fewer bands keep the lists to a few entries an edge.
    if (total <= 4 * n || count === 1) break;
    count = Math.ceil(count / 4);
  }
  spend(budget, total);
  const start = new Int32Array(count + 1), edges = new Int32Array(total);
  for (let i = 0; i < n; i++) for (let k = low[i]; k <= high[i]; k++) start[k]++;
  // Each entry is first its band's end, and filling from there leaves it the band's first.
  for (let k = 1; k <= count; k++) start[k] += start[k - 1];
  for (let i = n - 1; i >= 0; i--) for (let k = low[i]; k <= high[i]; k++) edges[--start[k]] = i;
  return { start, edges };
}

/** Whether a ray from the point towards +x crosses the ring an odd number of times: only its band's edges can. */
function holds(ring: Ring, [x, y]: Point, budget: NestBudget): boolean {
  const p = ring.points, { start, edges } = ring.bands ??= bandsOf(ring, budget), k = bandAt(ring.box, start.length - 1, y);
  spend(budget, start[k + 1] - start[k] + 1);
  let inside = false;
  for (let e = start[k], end = start[k + 1]; e < end; e++) {
    const i = edges[e], j = i === 0 ? p.length - 1 : i - 1;
    const ax = p[i][0], ay = p[i][1], bx = p[j][0], by = p[j][1];
    if (ay > y !== by > y && x < ax + (y - ay) * (bx - ax) / (by - ay)) inside = !inside;
  }
  return inside;
}

/** Whether `a` covers `b`, with room for the rounding of the crossing that `holds` computes. */
function covers(a: Box, b: Box): boolean {
  const slack = 1e-9 * (Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2]) + Math.abs(a[3]));
  return b[0] >= a[0] - slack && b[1] >= a[1] - slack && b[2] <= a[2] + slack && b[3] <= a[3] + slack;
}

/** Whether two rings have the same points in the same cyclic order, either way round. */
function lies(a: readonly Point[], b: readonly Point[], budget: NestBudget): boolean {
  const n = a.length;
  // The search for a's first point reads b through, whether or not any point agrees.
  spend(budget, n);
  for (let k = 0; k < n; k++) {
    if (b[k][0] !== a[0][0] || b[k][1] !== a[0][1]) continue;
    for (const way of [1, n - 1]) {
      let i = 1;
      while (i < n && a[i][0] === b[(k + i * way) % n][0] && a[i][1] === b[(k + i * way) % n][1]) i++;
      spend(budget, i);
      if (i === n) return true;
    }
  }
  return false;
}

/**
 * One ring for each set of contours that lie on each other, with the sum of their windings; none where that sum makes
 * no difference under the rule. No ring holds another of its own size, so each would be drawn for itself.
 */
function merged(rings: readonly Ring[], rule: FillRule, budget: NestBudget): Ring[] {
  const alike = new Map<string, Ring[]>(), out: Ring[] = [];
  for (const ring of rings) {
    const key = `${ring.points.length} ${ring.box.join(' ')}`;
    let kept = alike.get(key);
    if (kept === undefined) alike.set(key, kept = []);
    spend(budget, ring.points.length + kept.length);
    const under = kept.find(other => lies(other.points, ring.points, budget));
    if (under !== undefined) under.winding += ring.winding;
    else { kept.push(ring); out.push(ring); }
  }
  return out.filter(({ winding }) => (rule === 'nonzero' ? winding !== 0 : (winding & 1) !== 0));
}

/** A tree over ring boxes: each node bounds its rings' boxes and areas, and a leaf lists them. */
interface Node {
  readonly box: Box;
  readonly largest: number;
  readonly rings: readonly Ring[];
  readonly children: readonly Node[];
}

const LEAF = 8;

function tree(rings: Ring[]): Node {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, largest = 0;
  for (const { box, area } of rings) {
    x0 = Math.min(x0, box[0]);
    y0 = Math.min(y0, box[1]);
    x1 = Math.max(x1, box[2]);
    y1 = Math.max(y1, box[3]);
    largest = Math.max(largest, Math.abs(area));
  }
  const box: Box = [x0, y0, x1, y1];
  if (rings.length <= LEAF) return { box, largest, rings, children: [] };
  // Halved by centre along the longer side.
  const k = x1 - x0 >= y1 - y0 ? 0 : 1;
  rings.sort((a, b) => a.box[k] + a.box[k + 2] - b.box[k] - b.box[k + 2]);
  const half = rings.length >> 1;
  return { box, largest, rings: [], children: [tree(rings.slice(0, half)), tree(rings.slice(half))] };
}

/** Calls `found` for each ring larger than `ring` whose box covers its box and `wanted` takes, holding all its points. */
function holders(node: Node, ring: Ring, budget: NestBudget, wanted: (other: Ring) => boolean, found: (other: Ring) => void): void {
  const area = Math.abs(ring.area);
  if (node.largest <= area || !covers(node.box, ring.box)) return;
  for (const child of node.children) holders(child, ring, budget, wanted, found);
  spend(budget, node.rings.length);
  for (const other of node.rings) {
    if (Math.abs(other.area) > area && covers(other.box, ring.box) && wanted(other) && ring.points.every(p => holds(other, p, budget))) found(other);
  }
}

/**
 * The shapes that `contours` fill under `rule`: one per outer boundary, with its holes. Contours that enclose no area
 * are left out, as are boundaries the rule makes no difference across (same direction inside one another, nonzero).
 * The work is taken from `budget`, and contours that would take more are refused.
 */
export function nestContours(
  contours: readonly (readonly Point[])[], rule: FillRule, budget: NestBudget = { steps: NEST_STEPS },
): OutlineShape[] {
  if (rule !== 'nonzero' && rule !== 'evenodd') fail(`fill rule must be nonzero or evenodd, got ${String(rule)}`);
  const drawn: Ring[] = [];
  for (const contour of contours) {
    const points = clean(contour);
    if (points.length < 3) continue;
    let area = 0;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) area += points[j][0] * points[i][1] - points[i][0] * points[j][1];
    if (area === 0) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of points) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
    drawn.push({ points, area: area / 2, winding: Math.sign(area), box: [x0, y0, x1, y1], index: drawn.length });
  }
  const rings = merged(drawn, rule, budget);
  const root = tree(rings.slice());
  const filled = (winding: number): boolean => (rule === 'nonzero' ? winding !== 0 : (winding & 1) !== 0);
  const outers = new Map<Ring, OutlineShape>(), holes: Ring[] = [];
  for (const ring of rings) {
    // The winding just outside the ring: a sum, so nothing keeps the list of rings round each one.
    let outside = 0;
    holders(root, ring, budget, () => true, r => { outside += r.winding; });
    const before = filled(outside), after = filled(outside + ring.winding);
    if (!before && after) outers.set(ring, shape(ring.points));
    else if (before && !after) holes.push(ring);
  }
  for (const hole of holes) {
    let owner: Ring | null = null;
    const nearer = (r: Ring): boolean => {
      if (!outers.has(r)) return false;
      if (owner === null) return true;
      const a = Math.abs(r.area), b = Math.abs(owner.area);
      return a < b || (a === b && r.index < owner.index);
    };
    holders(root, hole, budget, nearer, r => { owner = r; });
    if (owner !== null) outers.get(owner)!.holes.push(hole.points);
  }
  return [...outers.values()];
}
