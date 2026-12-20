import { assert } from '../core/assert.ts';
import type { Color2D } from './scene.ts';

type Point = [number, number];
type Ring = { points: Point[]; closed: boolean };
export interface LinearGradient2D {
  readonly start: readonly [number, number];
  readonly end: readonly [number, number];
  /** Strictly increasing offsets from 0 to 1, clamped outside the gradient. */
  readonly stops: readonly (readonly [number, Color2D])[];
}
type Paint = Color2D | LinearGradient2D;
export interface PathStyle2D {
  fill?: Paint;
  stroke?: { width: number; color: Paint };
}
export interface PathGeometry2D {
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  readonly indices: Uint32Array;
}
type Output = { positions: number[]; colors: number[]; indices: number[] };

function point(x: number, y: number): Point {
  assert(Number.isFinite(Math.fround(x)) && Number.isFinite(Math.fround(y)), 'Invalid path coordinate');
  return [x, y];
}
function same(a: Point, b: Point) { return a[0] === b[0] && a[1] === b[1]; }
function mid(a: Point, b: Point): Point { return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; }

// Distance to the segment also catches collinear control points beyond either end.
function distance(a: Point, b: Point, p: Point) {
  const x = b[0] - a[0], y = b[1] - a[1];
  const u = p[0] - a[0], v = p[1] - a[1];
  const t = Math.max(0, Math.min(1, (u*x + v*y) / (x*x + y*y || 1)));
  return Math.hypot(u - t*x, v - t*y);
}

function flatten(out: Point[], a: Point, b: Point, c: Point, d: Point, tolerance: number, depth = 0) {
  if (distance(a, d, b) <= tolerance && distance(a, d, c) <= tolerance) {
    if (!same(a, d)) out.push(d);
    return;
  }
  assert(depth < 16, 'Path exceeds curve subdivision limit');
  const ab = mid(a, b), bc = mid(b, c), cd = mid(c, d);
  const left = mid(ab, bc), right = mid(bc, cd), split = mid(left, right);
  flatten(out, a, ab, left, split, tolerance, depth + 1);
  flatten(out, split, right, cd, d, tolerance, depth + 1);
}

// Union consistently wound segment rectangles and outside joins. This keeps
// translucent strokes single-covered even where a thick stroke folds over itself.
function outline(rings: Ring[], radius: number) {
  const polygons: Point[][] = [];
  for (const { points, closed } of rings) {
    const n = points.length;
    if (n < 2) continue;
    const normals: Point[] = [];
    for (let i = 0; i < (closed ? n : n - 1); i++) {
      const a = points[i], b = points[(i + 1) % n];
      const x = b[0] - a[0], y = b[1] - a[1], length = Math.hypot(x, y);
      const u = -y / length, v = x / length;
      normals.push([u, v]);
      const dx = radius*u, dy = radius*v;
      polygons.push([[a[0]-dx,a[1]-dy], [b[0]-dx,b[1]-dy], [b[0]+dx,b[1]+dy], [a[0]+dx,a[1]+dy]]);
    }
    for (let i = closed ? 0 : 1; i < normals.length; i++) {
      const [x,y] = points[i], [u,v] = normals[(i + normals.length - 1) % normals.length], [s,t] = normals[i];
      const turn = u*t - v*s;
      if (!turn) continue;
      const r = turn > 0 ? -radius : radius;
      const join: Point[] = [[x,y], [x+r*u,y+r*v]];
      const dot = 1 + u*s + v*t;
      if (dot >= 2 / 16) join.push([x+r*(u+s)/dot, y+r*(v+t)/dot]); // miter limit 4
      join.push([x+r*s,y+r*t]);
      polygons.push(turn > 0 ? join : join.reverse());
    }
  }
  return polygons;
}

type Edge = { a: Point; b: Point; sign: number; x: number };
function at({ a, b }: Edge, y: number) {
  if (y === a[1]) return a[0];
  if (y === b[1]) return b[0];
  return a[0] + (b[0] - a[0]) * ((y - a[1]) / (b[1] - a[1]));
}

// A fan is safe when all rays from the first vertex turn strictly in one
// direction inside one open half-plane. The half-plane test excludes a
// second turn around the origin, which would violate even-odd coverage.
function fanDirection(p: Point[], rounded: boolean): number {
  const ox = rounded ? Math.fround(p[0][0]) : p[0][0], oy = rounded ? Math.fround(p[0][1]) : p[0][1];
  const ax = (rounded ? Math.fround(p[1][0]) : p[1][0]) - ox;
  const ay = (rounded ? Math.fround(p[1][1]) : p[1][1]) - oy;
  let prevX = ax, prevY = ay, sign = 1;
  for (let i = 2; i < p.length; i++) {
    const x = (rounded ? Math.fround(p[i][0]) : p[i][0]) - ox;
    const y = (rounded ? Math.fround(p[i][1]) : p[i][1]) - oy;
    const side = ax * y - ay * x;
    if (i === 2 && side < 0) sign = -1;
    if (!(sign * side > 0 && sign * (prevX * y - prevY * x) > 0)) return 0;
    prevX = x;
    prevY = y;
  }
  return sign;
}

function solidFan(p: Point[], color: Color2D): PathGeometry2D | undefined {
  if (p.length < 3) return;
  const direction = fanDirection(p, false);
  // Float32 storage can collapse edges or reverse a narrow triangle.
  if (!direction || fanDirection(p, true) !== direction) return;
  const positions = new Float32Array(p.length * 2), colors = new Float32Array(p.length * 4);
  const indices = new Uint32Array((p.length - 2) * 3);
  let k = 0;
  for (let i = 0; i < p.length; i++) {
    positions[2*i] = p[i][0]; positions[2*i+1] = p[i][1];
    for (let j = 0; j < 4; j++) colors[4*i+j] = color[j];
    if (i < 2) continue;
    indices[k++] = 0;
    indices[k++] = direction > 0 ? i - 1 : i;
    indices[k++] = direction > 0 ? i : i - 1;
  }
  return { positions, colors, indices };
}

// Sweep perpendicular to the gradient. Splitting at stops makes color affine
// within every triangle, including the two clamped regions.
function sweep(polygons: Point[][], paint: Paint, union: boolean, out: Output) {
  let ox = 0, oy = 0, u = 0, v = 1, length = 1;
  const levels = new Set<number>();
  const stops = 'stops' in paint ? paint.stops : null;
  if ('stops' in paint) {
    [ox, oy] = paint.start;
    const x = paint.end[0] - ox, y = paint.end[1] - oy;
    length = Math.hypot(x, y);
    u = x / length;
    v = y / length;
    for (const [offset] of paint.stops) levels.add(offset * length);
  }
  const edges: Edge[] = [];
  for (const polygon of polygons) {
    if (polygon.length < 3) continue;
    const p = stops ? polygon.map(([x,y]): Point => [(x-ox)*v - (y-oy)*u, (x-ox)*u + (y-oy)*v]) : polygon;
    let a = p[p.length - 1];
    for (const b of p) {
      levels.add(b[1]);
      if (a[1] < b[1]) edges.push({ a, b, sign: 1, x: 0 });
      if (a[1] > b[1]) edges.push({ a: b, b: a, sign: -1, x: 0 });
      a = b;
    }
  }
  edges.sort((a,b) => a.a[1] - b.a[1]);
  // A pair can swap order only inside their common vertical interval.
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    for (let j = i + 1; j < edges.length && edges[j].a[1] < e.b[1]; j++) {
      const f = edges[j], lo = f.a[1], hi = Math.min(e.b[1], f.b[1]);
      const a = at(e, lo) - at(f, lo), b = at(e, hi) - at(f, hi);
      if (a*b < 0) levels.add(lo + (hi-lo) * (a / (a-b)));
    }
  }
  function vertex(x: number, y: number) {
    out.positions.push(ox + x*v + y*u, oy - x*u + y*v);
    if (!stops) {
      out.colors.push(...paint as Color2D);
      return;
    }
    const t = y / length;
    let i = 1;
    while (i < stops.length - 1 && stops[i][0] < t) i++;
    const [l,a] = stops[i-1], [h,b] = stops[i];
    const w = Math.min(1, Math.max(0, (t-l)/(h-l)));
    for (let k = 0; k < 4; k++) out.colors.push(a[k] + (b[k]-a[k])*w);
  }
  const ys = Array.from(levels).sort((a,b) => a-b);
  let next = 0;
  let active: Edge[] = [];
  for (let i = 1; i < ys.length; i++) {
    const lo = ys[i-1], hi = ys[i];
    active = active.filter(e => e.b[1] > lo);
    while (next < edges.length && edges[next].a[1] <= lo) active.push(edges[next++]);
    for (const e of active) e.x = at(e, (lo+hi)/2);
    active.sort((a,b) => a.x-b.x);
    let winding = 0, left = active[0];
    for (const right of active) {
      if (!winding) left = right;
      winding = union ? winding + right.sign : winding ^ 1;
      if (winding) continue;
      const a = at(left,lo), b = at(right,lo), c = at(right,hi), d = at(left,hi);
      if (a >= b && d >= c) continue;
      const base = out.positions.length / 2;
      vertex(a,lo); vertex(b,lo); vertex(c,hi); vertex(d,hi);
      if (a < b) out.indices.push(base,base+1,base+2);
      if (d < c) out.indices.push(base,base+2,base+3);
    }
  }
}

function equalColor(a: Color2D, b: Color2D) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}
function matches(a?: Paint, b?: Paint) {
  if (!a || !b) return a === b;
  if (!('stops' in a)) return !('stops' in b) && equalColor(a,b);
  if (!('stops' in b) || a.start[0] !== b.start[0] || a.start[1] !== b.start[1]
    || a.end[0] !== b.end[0] || a.end[1] !== b.end[1] || a.stops.length !== b.stops.length) return false;
  for (let i = 0; i < a.stops.length; i++) {
    if (a.stops[i][0] !== b.stops[i][0] || !equalColor(a.stops[i][1], b.stops[i][1])) return false;
  }
  return true;
}
function color(c: Color2D): Color2D {
  assert(c.length === 4 && c.every(x => Number.isFinite(Math.fround(x))) && c[3] >= 0 && c[3] <= 1, 'Invalid path color');
  return [...c];
}
function snapshot(paint: Paint): Paint {
  if (!('stops' in paint)) return color(paint);
  const start = point(...paint.start), end = point(...paint.end);
  assert(!same(start,end) && paint.stops.length >= 2, 'Invalid linear gradient');
  let previous = -1;
  const stops = paint.stops.map(([offset,c]): [number, Color2D] => {
    assert(offset >= 0 && offset <= 1 && offset > previous, 'Invalid gradient offsets');
    previous = offset;
    return [offset, color(c)];
  });
  return { start, end, stops };
}

/** Local coordinates. Fill implicitly closes each contour using even-odd.
 * Strokes have butt caps and miter joins, beveled beyond four half-widths. */
class VectorPath {
  private rings: Ring[] = [];
  private tolerance: number;
  private cache?: { fill?: Paint; stroke?: Paint; width?: number; data: PathGeometry2D };
  constructor(tolerance: number) {
    assert(Number.isFinite(tolerance) && tolerance > 0, 'Invalid curve tolerance');
    this.tolerance = tolerance;
  }
  clear() {
    this.cache = undefined;
    this.rings.length = 0;
    return this;
  }
  moveTo(x: number, y: number) {
    this.rings.push({ points: [point(x,y)], closed: false });
    this.cache = undefined;
    return this;
  }
  private current() {
    const ring = this.rings.at(-1);
    assert(ring && !ring.closed, 'Start a contour with moveTo');
    return ring.points;
  }
  lineTo(x: number, y: number) {
    const p = this.current(), end = point(x,y);
    if (!same(p[p.length-1],end)) {
      p.push(end);
      this.cache = undefined;
    }
    return this;
  }
  quadraticCurveTo(cx: number, cy: number, x: number, y: number) {
    const a = this.current().at(-1)!;
    return this.bezierCurveTo((a[0]+2*cx)/3, (a[1]+2*cy)/3, (x+2*cx)/3, (y+2*cy)/3, x, y);
  }
  bezierCurveTo(ax: number, ay: number, bx: number, by: number, x: number, y: number) {
    const p = this.current(), curve: Point[] = [];
    flatten(curve, p[p.length-1], point(ax,ay), point(bx,by), point(x,y), this.tolerance);
    for (const q of curve) p.push(q);
    this.cache = undefined;
    return this;
  }
  closePath() {
    const p = this.current();
    if (p.length > 1 && same(p[0],p[p.length-1])) p.pop();
    this.rings[this.rings.length-1].closed = true;
    this.cache = undefined;
    return this;
  }
  poly(xy: ArrayLike<number>) {
    assert(xy.length >= 6 && xy.length % 2 === 0, 'Expected polygon XY pairs');
    const points: Point[] = [];
    for (let i = 0; i < xy.length; i += 2) {
      const p = point(xy[i], xy[i+1]);
      if (!points.length || !same(points[points.length-1],p)) points.push(p);
    }
    this.rings.push({ points, closed: false });
    return this.closePath();
  }
  /** Treat returned arrays as read-only. Repeated calls reuse the last geometry. */
  tessellate(style: PathStyle2D): PathGeometry2D {
    const c = this.cache, width = style.stroke?.width;
    if (c && c.width === width && matches(c.fill,style.fill) && matches(c.stroke,style.stroke?.color)) return c.data;
    assert(style.fill || style.stroke, 'Expected a fill or stroke');
    if (style.stroke) assert(width && width > 0 && Number.isFinite(Math.fround(width)), 'Invalid stroke width');
    const fill = style.fill && snapshot(style.fill), stroke = style.stroke && snapshot(style.stroke.color);
    if (fill && !stroke && !('stops' in fill) && this.rings.length === 1) {
      const data = solidFan(this.rings[0].points, fill);
      if (data) {
        this.cache = { fill, data };
        return data;
      }
    }
    const out: Output = { positions: [], colors: [], indices: [] };
    if (fill) sweep(this.rings.map(r => r.points), fill, false, out);
    if (stroke) sweep(outline(this.rings,width! / 2), stroke, true, out);
    const data = {
      positions: new Float32Array(out.positions), colors: new Float32Array(out.colors), indices: new Uint32Array(out.indices),
    };
    assert(data.positions.every(Number.isFinite), 'Path exceeds float range');
    this.cache = { fill, stroke, width, data };
    return data;
  }
}

export type VectorPath2D = VectorPath;
export function createPath2D(tolerance = 0.25): VectorPath2D { return new VectorPath(tolerance); }
