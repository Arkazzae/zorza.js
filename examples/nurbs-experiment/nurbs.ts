// NURBS surfaces: evaluation, analytic normals and bounded tessellation into the engine's Geometry.
// Written from the definitions: the Cox-de Boor recurrence for the basis, the B-spline derivative as a difference
// of the two basis functions one degree lower, and the quotient rule on homogeneous coordinates (the treatment in
// Piegl and Tiller, The NURBS Book, chapters 2 to 4). Trimming curves are out of scope: a patch is its whole
// parameter square.
//
// Seam rule: what lies on a patch side depends only on that side's curve (its degree, knots, control points and
// weights) and on the side's segment count. It never depends on the rest of the patch or on the interior grid,
// which a strip of triangles joins to the side. So two patches that share an edge and use one segment count on it
// have bit-identical positions there, in either direction of travel. `tessellateNurbs` with several patches gives
// every shared edge the larger of the counts its patches ask for. Shared means the same numbers: a rescaled set of
// weights or a split edge (a T-junction) is a different curve here.

import { fail } from '../../src/core/assert.ts';
import type { Geometry } from '../../src/asset/primitives.ts';

export const MAX_DEGREE = 7;
export const MAX_SEGMENTS = 4096;

// Knots are normalised to [0, 1] and rounded to this grid, so that 1 - knot is exact and a knot vector stored
// mirrored in a neighbouring patch normalises to the same numbers.
const KNOT_GRID = 2 ** 32;

export interface NurbsSurfaceInput {
  readonly name: string;
  readonly degreeU: number;
  readonly degreeV: number;
  /** Clamped: the first and the last degree + 1 knots are equal. Interior knots repeat at most degree times. */
  readonly knotsU: ArrayLike<number>;
  readonly knotsV: ArrayLike<number>;
  /** x, y, z per control point, point (iu, iv) at iu * countV + iv. */
  readonly points: ArrayLike<number>;
  /** One positive weight per control point. Default 1. */
  readonly weights?: ArrayLike<number>;
}

export interface NurbsSurface {
  readonly name: string;
  readonly degreeU: number;
  readonly degreeV: number;
  readonly countU: number;
  readonly countV: number;
  /** Normalised to [0, 1]. */
  readonly knotsU: Float64Array;
  readonly knotsV: Float64Array;
  /** x, y, z, w per control point, not multiplied by w. */
  readonly control: Float64Array;
  /** Diagonal of the control points' box, the scale of the degeneracy test. */
  readonly size: number;
}

export type Side = 'vMin' | 'uMax' | 'vMax' | 'uMin';
// Counter-clockwise around the parameter square.
const SIDES: readonly Side[] = ['vMin', 'uMax', 'vMax', 'uMin'];

export interface PatchDensity {
  /** Interior grid segments along u and along v, 2 to MAX_SEGMENTS. */
  readonly u: number;
  readonly v: number;
  /** Segments on a side, 1 to MAX_SEGMENTS. Default: u on vMin and vMax, v on uMin and uMax. */
  readonly edges?: Partial<Record<Side, number>>;
}

export interface NurbsTessellation {
  /** One for every patch, or one per patch. */
  readonly segments: PatchDensity | readonly PatchDensity[];
  /** Refused before the output is allocated when the patches need more. */
  readonly maxTriangles: number;
}

function knotVector(name: string, axis: string, knots: ArrayLike<number>, degree: number): Float64Array {
  if (!Number.isInteger(degree) || degree < 1 || degree > MAX_DEGREE) fail(`nurbs "${name}": degree${axis} must be 1 to ${MAX_DEGREE}, got ${degree}`);
  const n = knots.length - degree - 1;
  if (n < degree + 1) fail(`nurbs "${name}": knots${axis} needs at least ${2 * degree + 2} values for degree ${degree}`);
  const first = knots[0], span = knots[knots.length - 1] - first;
  if (!(span > 0) || !Number.isFinite(span)) fail(`nurbs "${name}": knots${axis} must cover a finite, non-empty range`);
  const out = new Float64Array(knots.length);
  let repeat = 1;
  for (let i = 0; i < knots.length; i++) {
    if (!Number.isFinite(knots[i]) || (i > 0 && knots[i] < knots[i - 1])) fail(`nurbs "${name}": knots${axis}[${i}] is not finite and non-decreasing`);
    out[i] = Math.round((knots[i] - first) / span * KNOT_GRID) / KNOT_GRID;
    repeat = i > 0 && out[i] === out[i - 1] ? repeat + 1 : 1;
    if (repeat > degree && out[i] > 0 && out[i] < 1) fail(`nurbs "${name}": an interior knot of knots${axis} repeats more than ${degree} times`);
  }
  if (out[degree] !== 0 || out[n] !== 1 || out[degree + 1] === 0 || out[n - 1] === 1) {
    fail(`nurbs "${name}": knots${axis} must be clamped, with exactly ${degree + 1} equal knots at each end`);
  }
  return out;
}

export function createNurbsSurface(input: NurbsSurfaceInput): NurbsSurface {
  const { name, degreeU, degreeV, points, weights } = input;
  const knotsU = knotVector(name, 'U', input.knotsU, degreeU), knotsV = knotVector(name, 'V', input.knotsV, degreeV);
  const countU = knotsU.length - degreeU - 1, countV = knotsV.length - degreeV - 1, count = countU * countV;
  if (points.length !== count * 3) fail(`nurbs "${name}": points needs ${count * 3} numbers (${countU} x ${countV}), got ${points.length}`);
  if (weights && weights.length !== count) fail(`nurbs "${name}": weights needs ${count} numbers, got ${weights.length}`);
  const control = new Float64Array(count * 4);
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) {
      // Adding 0 turns -0 into 0, which would otherwise differ in the stored bytes.
      const value = points[i * 3 + k] + 0;
      if (!Number.isFinite(value)) fail(`nurbs "${name}": points[${i * 3 + k}] is not finite`);
      control[i * 4 + k] = value;
      low[k] = Math.min(low[k], value);
      high[k] = Math.max(high[k], value);
    }
    const w = weights ? weights[i] : 1;
    if (!(w > 0) || !Number.isFinite(w)) fail(`nurbs "${name}": weights[${i}] must be positive and finite`);
    control[i * 4 + 3] = w;
  }
  const size = Math.hypot(high[0] - low[0], high[1] - low[1], high[2] - low[2]);
  return { name, degreeU, degreeV, countU, countV, knotsU, knotsV, control, size };
}

/** The last span start at or before t, among the spans that hold control points. */
function findSpan(knots: ArrayLike<number>, degree: number, t: number): number {
  let low = degree, high = knots.length - degree - 2;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (knots[mid] <= t) low = mid; else high = mid - 1;
  }
  return low;
}

/** The degree + 1 basis values that are non-zero on `span`, for control points span - degree to span. */
function basis(knots: ArrayLike<number>, degree: number, span: number, t: number): number[] {
  const out = [1];
  for (let p = 1; p <= degree; p++) {
    let carried = 0;
    for (let r = 0; r < p; r++) {
      const right = knots[span + r + 1], left = knots[span + r + 1 - p];
      const part = out[r] / (right - left);
      out[r] = carried + (right - t) * part;
      carried = (t - left) * part;
    }
    out[p] = carried;
  }
  return out;
}

function derivative(knots: ArrayLike<number>, degree: number, span: number, t: number): number[] {
  const lower = degree === 1 ? [1] : basis(knots, degree - 1, span, t);
  return Array.from({ length: degree + 1 }, (_, r) => {
    const i = span - degree + r;
    const rising = r > 0 ? degree * lower[r - 1] / (knots[i + degree] - knots[i]) : 0;
    const falling = r < degree ? degree * lower[r] / (knots[i + degree + 1] - knots[i + 1]) : 0;
    return rising - falling;
  });
}

export interface SurfacePoint {
  readonly point: [number, number, number];
  readonly du: [number, number, number];
  readonly dv: [number, number, number];
}

/**
 * Position and partial derivatives at (u, v) in [0, 1], with respect to the normalised parameters. On an interior
 * knot the derivative is the one of the span that starts there.
 */
export function evaluateNurbs(surface: NurbsSurface, u: number, v: number): SurfacePoint {
  if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) fail(`nurbs "${surface.name}": (u, v) must lie in [0, 1], got (${u}, ${v})`);
  const { degreeU: p, degreeV: q, knotsU, knotsV, countV, control } = surface;
  const su = findSpan(knotsU, p, u), sv = findSpan(knotsV, q, v);
  const nu = basis(knotsU, p, su, u), nv = basis(knotsV, q, sv, v);
  const du = derivative(knotsU, p, su, u), dv = derivative(knotsV, q, sv, v);
  // Homogeneous sums: x w, y w, z w, w, then the same for each derivative.
  const a = [0, 0, 0, 0], au = [0, 0, 0, 0], av = [0, 0, 0, 0];
  for (let i = 0; i <= p; i++) for (let j = 0; j <= q; j++) {
    const at = ((su - p + i) * countV + sv - q + j) * 4, w = control[at + 3];
    for (let k = 0; k < 4; k++) {
      const h = k === 3 ? w : control[at + k] * w;
      a[k] += nu[i] * nv[j] * h;
      au[k] += du[i] * nv[j] * h;
      av[k] += nu[i] * dv[j] * h;
    }
  }
  const point: [number, number, number] = [a[0] / a[3], a[1] / a[3], a[2] / a[3]];
  const quotient = (d: number[]): [number, number, number] => [0, 1, 2].map((k) => (d[k] - d[3] * point[k]) / a[3]) as [number, number, number];
  return { point, du: quotient(au), dv: quotient(av) };
}

const NUDGE = 1e-6;

function crossNormal({ du, dv }: SurfacePoint, size: number): [number, number, number] | null {
  const x = du[1] * dv[2] - du[2] * dv[1], y = du[2] * dv[0] - du[0] * dv[2], z = du[0] * dv[1] - du[1] * dv[0];
  const length = Math.hypot(x, y, z), a = Math.hypot(...du), b = Math.hypot(...dv), floor = 1e-9 * size;
  return a > floor && b > floor && length > 1e-9 * a * b ? [x / length, y / length, z / length] : null;
}

/**
 * The unit normal du x dv. Where that vanishes (a side collapsed to a point, such as a sphere's pole) it is the
 * normal a step of 1e-6 towards the middle of the domain, along v, else along u, else along both: the limit from
 * inside the patch. A patch with no normal there either fails.
 */
export function nurbsNormal(surface: NurbsSurface, u: number, v: number): [number, number, number] {
  return normalAt(surface, u, v, evaluateNurbs(surface, u, v));
}

function normalAt(surface: NurbsSurface, u: number, v: number, at: SurfacePoint): [number, number, number] {
  const u1 = u < 0.5 ? u + NUDGE : u - NUDGE, v1 = v < 0.5 ? v + NUDGE : v - NUDGE;
  return crossNormal(at, surface.size)
    ?? crossNormal(evaluateNurbs(surface, u, v1), surface.size)
    ?? crossNormal(evaluateNurbs(surface, u1, v), surface.size)
    ?? crossNormal(evaluateNurbs(surface, u1, v1), surface.size)
    ?? fail(`nurbs "${surface.name}": no normal at (${u}, ${v}), the patch is degenerate there`);
}

interface Edge {
  /** The side's curve in its canonical direction: x, y, z, w per control point. */
  readonly control: number[];
  readonly knots: number[];
  readonly degree: number;
  /** The patch parameter runs against the canonical direction. */
  readonly reversed: boolean;
  readonly point: boolean;
  readonly key: string;
}

/** The side's curve, read in whichever direction gives the smaller list of numbers, so both neighbours agree. */
function edgeOf(surface: NurbsSurface, side: Side): Edge {
  const alongU = side === 'vMin' || side === 'vMax';
  const { countU, countV } = surface;
  const degree = alongU ? surface.degreeU : surface.degreeV;
  const knots = Array.from(alongU ? surface.knotsU : surface.knotsV);
  const points = Array.from({ length: alongU ? countU : countV }, (_, i) => {
    const at = alongU ? i * countV + (side === 'vMin' ? 0 : countV - 1) : (side === 'uMin' ? 0 : countU - 1) * countV + i;
    return Array.from(surface.control.subarray(at * 4, at * 4 + 4));
  });
  const forward = [degree, points.length, ...knots, ...points.flat()];
  const mirrored = knots.map((k) => 1 - k).reverse(), backward = points.slice().reverse();
  const other = [degree, points.length, ...mirrored, ...backward.flat()];
  let reversed = false;
  for (let i = 0; i < forward.length; i++) {
    if (forward[i] === other[i]) continue;
    reversed = other[i] < forward[i];
    break;
  }
  return {
    control: (reversed ? backward : points).flat(),
    knots: reversed ? mirrored : knots,
    degree, reversed,
    point: points.every((p) => p[0] === points[0][0] && p[1] === points[0][1] && p[2] === points[0][2]),
    key: (reversed ? other : forward).join(),
  };
}

/** Sample i of n along the canonical curve. The ends and a collapsed side are control points, exactly. */
function edgeSample(edge: Edge, i: number, n: number, out: Float32Array, at: number): void {
  const { control, knots, degree } = edge;
  if (edge.point || i === 0 || i === n) {
    const from = !edge.point && i === n ? control.length - 4 : 0;
    for (let k = 0; k < 3; k++) out[at + k] = control[from + k];
    return;
  }
  const t = i / n, span = findSpan(knots, degree, t), values = basis(knots, degree, span, t);
  const sum = [0, 0, 0, 0];
  for (let r = 0; r <= degree; r++) {
    const c = (span - degree + r) * 4, w = control[c + 3];
    for (let k = 0; k < 4; k++) sum[k] += values[r] * (k === 3 ? w : control[c + k] * w);
  }
  for (let k = 0; k < 3; k++) out[at + k] = sum[k] / sum[3];
}

function segmentCount(name: string, what: string, n: number, min: number): number {
  if (!Number.isInteger(n) || n < min || n > MAX_SEGMENTS) fail(`nurbs "${name}": ${what} must be an integer from ${min} to ${MAX_SEGMENTS}, got ${n}`);
  return n;
}

/**
 * Tessellates the patches into one Geometry: an interior grid per patch and, around it, a strip to the side's own
 * samples. uv is the normalised (u, v), triangles are counter-clockwise seen from du x dv, and no groups are set.
 * Vertices are not shared between patches (their normals may differ), but their positions on a shared edge are
 * identical. Triangles that a collapsed side would flatten are left out.
 */
export function tessellateNurbs(patches: NurbsSurface | readonly NurbsSurface[], options: NurbsTessellation): Geometry {
  const list = Array.isArray(patches) ? patches as readonly NurbsSurface[] : [patches as NurbsSurface];
  const { segments, maxTriangles } = options;
  if (!list.length) fail('nurbs: no patches');
  if (!Number.isInteger(maxTriangles) || maxTriangles < 1) fail(`nurbs: maxTriangles must be a positive integer, got ${maxTriangles}`);
  const shared = new Map<string, number>();
  const plans = list.map((surface, i) => {
    const density = Array.isArray(segments) ? (segments as readonly PatchDensity[])[i] : segments as PatchDensity;
    if (!density) fail(`nurbs "${surface.name}": no segments for patch ${i}`);
    const u = segmentCount(surface.name, 'segments.u', density.u, 2), v = segmentCount(surface.name, 'segments.v', density.v, 2);
    const sides = SIDES.map((side) => {
      const edge = edgeOf(surface, side);
      const wanted = segmentCount(surface.name, `segments.edges.${side}`, density.edges?.[side] ?? (side === 'vMin' || side === 'vMax' ? u : v), 1);
      shared.set(edge.key, Math.max(shared.get(edge.key) ?? 0, wanted));
      return edge;
    });
    return { surface, u, v, sides };
  });
  let vertices = 0, triangles = 0;
  for (const { u, v, sides } of plans) {
    vertices += (u - 1) * (v - 1);
    triangles += 2 * (u - 2) * (v - 2);
    sides.forEach((edge, s) => {
      const n = shared.get(edge.key)!;
      vertices += n;
      triangles += (s % 2 ? v : u) - 2 + (edge.point ? 0 : n);
    });
  }
  if (triangles > maxTriangles) fail(`nurbs: needs ${triangles} triangles, maxTriangles is ${maxTriangles}`);

  const positions = new Float32Array(vertices * 3), normals = new Float32Array(vertices * 3), uvs = new Float32Array(vertices * 2);
  const indices = new Uint32Array(triangles * 3);
  let next = 0, at = 0;
  const triangle = (a: number, b: number, c: number): void => { indices[at++] = a; indices[at++] = b; indices[at++] = c; };
  for (const { surface, u, v, sides } of plans) {
    const attribute = (i: number, s: number, t: number, point = evaluateNurbs(surface, s, t)): void => {
      normals.set(normalAt(surface, s, t, point), i * 3);
      uvs[i * 2] = s;
      uvs[i * 2 + 1] = t;
    };
    const first = next;
    const inner = (i: number, j: number): number => first + (j - 1) * (u - 1) + i - 1;
    for (let j = 1; j < v; j++) for (let i = 1; i < u; i++) {
      const at = evaluateNurbs(surface, i / u, j / v);
      positions.set(at.point, next * 3);
      attribute(next++, i / u, j / v, at);
    }
    for (let j = 1; j < v - 1; j++) for (let i = 1; i < u - 1; i++) {
      triangle(inner(i, j), inner(i + 1, j), inner(i + 1, j + 1));
      triangle(inner(i, j), inner(i + 1, j + 1), inner(i, j + 1));
    }
    // The outline, counter-clockwise: each side gives its samples but the last, which starts the next side.
    const outline = next;
    const counts = sides.map((edge) => shared.get(edge.key)!);
    sides.forEach((edge, s) => {
      const n = counts[s];
      for (let k = 0; k < n; k++) {
        const local = s < 2 ? k : n - k;
        edgeSample(edge, edge.reversed ? n - local : local, n, positions, next * 3);
        const t = local / n;
        attribute(next++, s === 1 ? 1 : s === 3 ? 0 : t, s === 0 ? 0 : s === 2 ? 1 : t);
      }
    });
    const total = next - outline;
    let start = 0;
    sides.forEach((edge, s) => {
      const n = counts[s], along = s % 2 ? v : u;
      const outer = (k: number): number => outline + (start + k) % total;
      const row = (k: number): number => s === 0 ? inner(k + 1, 1) : s === 1 ? inner(u - 1, k + 1) : s === 2 ? inner(u - 1 - k, v - 1) : inner(1, v - 1 - k);
      // Zip the side (parameters k / n) to the interior row (k / along), taking whichever comes next.
      for (let a = 0, b = 0; a < n || b < along - 2;) {
        if (a < n && (b === along - 2 || (a + 1) * along <= (b + 2) * n)) {
          if (!edge.point) triangle(outer(a), outer(a + 1), row(b));
          a++;
        } else {
          triangle(outer(a), row(b + 1), row(b));
          b++;
        }
      }
      start += n;
    });
  }
  return { positions, normals, uvs, indices, groups: [] };
}

// The nine control points and weights of a full circle as four quadratic arcs.
const CIRCLE = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0]] as const;
const CIRCLE_KNOTS = [0, 0, 0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1, 1, 1];

export interface RevolvedProfile {
  readonly name: string;
  readonly degree: number;
  readonly knots: ArrayLike<number>;
  /** (radius, height) per control point, bottom to top on the outside for outward normals. */
  readonly points: readonly (readonly [number, number])[];
  readonly weights?: readonly number[];
}

/** The exact surface of revolution of a profile about +Y: u runs once around, v along the profile. */
export function revolveNurbs(profile: RevolvedProfile): NurbsSurface {
  const points: number[] = [], weights: number[] = [];
  CIRCLE.forEach(([x, z], i) => profile.points.forEach(([radius, height], j) => {
    points.push(radius * x, height, -radius * z);
    weights.push((i % 2 ? Math.SQRT1_2 : 1) * (profile.weights?.[j] ?? 1));
  }));
  return createNurbsSurface({ name: profile.name, degreeU: 2, degreeV: profile.degree, knotsU: CIRCLE_KNOTS, knotsV: profile.knots, points, weights });
}

/** A sphere of `radius` as one rational biquadratic patch with both poles collapsed. */
export function nurbsSphere(radius: number): NurbsSurface {
  const r = radius, s = Math.SQRT1_2;
  return revolveNurbs({
    name: 'sphere', degree: 2, knots: [0, 0, 0, 0.5, 0.5, 1, 1, 1],
    points: [[0, -r], [r, -r], [r, 0], [r, r], [0, r]], weights: [1, s, 1, s, 1],
  });
}

/** A torus about +Y: `radius` to the middle of the tube, `tube` its radius. */
export function nurbsTorus(radius: number, tube: number): NurbsSurface {
  return revolveNurbs({
    name: 'torus', degree: 2, knots: CIRCLE_KNOTS,
    points: CIRCLE.map(([x, y]) => [radius + tube * x, tube * y] as const), weights: CIRCLE.map((_, i) => i % 2 ? Math.SQRT1_2 : 1),
  });
}
