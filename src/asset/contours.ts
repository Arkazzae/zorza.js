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
  readonly box: Box;
  /** Position among the rings, in contour order: it settles ties of equal area. */
  readonly index: number;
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
  // The same across the closing edge.
  for (let changed = true; changed && out.length > 2;) {
    changed = true;
    if (same(out[0], out[out.length - 1]) || back(out[out.length - 2], out[out.length - 1], out[0])) out.pop();
    else if (back(out[out.length - 1], out[0], out[1])) out.shift();
    else changed = false;
  }
  return out;
}

function holds(ring: Ring, [x, y]: Point): boolean {
  let inside = false;
  const p = ring.points;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [ax, ay] = p[i], [bx, by] = p[j];
    if (ay > y !== by > y && x < ax + (y - ay) * (bx - ax) / (by - ay)) inside = !inside;
  }
  return inside;
}

/** Whether `a` covers `b`, with room for the rounding of the crossing that `holds` computes. */
function covers(a: Box, b: Box): boolean {
  const slack = 1e-9 * (Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2]) + Math.abs(a[3]));
  return b[0] >= a[0] - slack && b[1] >= a[1] - slack && b[2] <= a[2] + slack && b[3] <= a[3] + slack;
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
function holders(node: Node, ring: Ring, wanted: (other: Ring) => boolean, found: (other: Ring) => void): void {
  const area = Math.abs(ring.area);
  if (node.largest <= area || !covers(node.box, ring.box)) return;
  for (const child of node.children) holders(child, ring, wanted, found);
  for (const other of node.rings) {
    if (Math.abs(other.area) > area && covers(other.box, ring.box) && wanted(other) && ring.points.every(p => holds(other, p))) found(other);
  }
}

/**
 * The shapes that `contours` fill under `rule`: one per outer boundary, with its holes. Contours that enclose no area
 * are left out, as are boundaries the rule makes no difference across (same direction inside one another, nonzero).
 */
export function nestContours(contours: readonly (readonly Point[])[], rule: FillRule): OutlineShape[] {
  if (rule !== 'nonzero' && rule !== 'evenodd') fail(`fill rule must be nonzero or evenodd, got ${String(rule)}`);
  const rings: Ring[] = [];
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
    rings.push({ points, area: area / 2, box: [x0, y0, x1, y1], index: rings.length });
  }
  const root = tree(rings.slice());
  const filled = (winding: number): boolean => (rule === 'nonzero' ? winding !== 0 : (winding & 1) !== 0);
  const outers = new Map<Ring, OutlineShape>(), holes: Ring[] = [];
  for (const ring of rings) {
    // The winding just outside the ring: a sum, so nothing keeps the list of rings round each one.
    let outside = 0;
    holders(root, ring, () => true, r => { outside += Math.sign(r.area); });
    const before = filled(outside), after = filled(outside + Math.sign(ring.area));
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
    holders(root, hole, nearer, r => { owner = r; });
    if (owner !== null) outers.get(owner)!.holes.push(hole.points);
  }
  return [...outers.values()];
}
