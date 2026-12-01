// Curves for tube() (primitives.ts): a curve is anything with getPoint(t) for t in [0, 1], as a three.js Curve
// subclass is. Catmull-Rom splines through points and quadratic and cubic Bézier curves are provided; tube() walks
// a curve by arc length and builds its frames as three.js's Curve base class does (getPointAt, getTangentAt,
// computeFrenetFrames), so a tube along the same points has the same vertices as three's TubeGeometry.
//
// Ported from three.js r187 (src/extras/core/Curve.js, src/extras/curves/CatmullRomCurve3.js,
// QuadraticBezierCurve3.js, CubicBezierCurve3.js, src/extras/core/Interpolations.js), MIT License, Copyright ©
// 2010-2026 three.js authors; full notice in THIRD_PARTY_NOTICES.md. The arithmetic keeps three's order of
// operations so results agree to the last bit where the JavaScript engine's Math functions do. Load-time code: it
// allocates.

import { fail } from '../core/assert.ts';

/** A point as three numbers or as an object with x, y and z (a three.js Vector3 has that shape). */
export type Vec3Like = ArrayLike<number> | { readonly x: number; readonly y: number; readonly z: number };

/**
 * A curve in space, t from 0 at its start to 1 at its end. Write your own with any getPoint (as a three.js
 * Curve subclass overrides getPoint). `arcLengthDivisions` (default 200, as three's) is how many samples
 * measure its length when it is walked at equal distances.
 */
export interface Curve {
  getPoint(t: number): Vec3Like;
  readonly arcLengthDivisions?: number;
}

/** How a Catmull-Rom spline is parameterised between its points (three.js's CatmullRomCurve3.curveType). */
export type CurveType = 'centripetal' | 'chordal' | 'catmullrom';

/** A Catmull-Rom spline through points (catmullRomCurve). */
export interface CatmullRomCurve extends Curve {
  readonly points: readonly (readonly [number, number, number])[];
  readonly closed: boolean;
  readonly curveType: CurveType;
  /** Used by curveType 'catmullrom' only. */
  readonly tension: number;
  getPoint(t: number): [number, number, number];
}

type V3 = [number, number, number];

/** A point given as three numbers or as { x, y, z }, as a finite triple; fails otherwise. */
export function vec3Of(where: string, p: Vec3Like | undefined): V3 {
  let x: number, y: number, z: number;
  if (p !== null && typeof p === 'object' && 'x' in p && !('length' in p)) {
    x = p.x; y = p.y; z = p.z;
  } else if (p !== null && typeof p === 'object' && typeof (p as ArrayLike<number>).length === 'number' && (p as ArrayLike<number>).length >= 3) {
    const a = p as ArrayLike<number>;
    x = a[0]; y = a[1]; z = a[2];
  } else {
    return fail(`${where} is not a point (three numbers, or an object with x, y and z)`);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) fail(`${where} is (${x}, ${y}, ${z}), not three finite numbers`);
  return [x, y, z];
}

/** One coordinate polynomial of three's CubicPoly. */
interface Poly { c0: number; c1: number; c2: number; c3: number }

function initPoly(p: Poly, x0: number, x1: number, t0: number, t1: number): void {
  p.c0 = x0;
  p.c1 = t0;
  p.c2 = -3 * x0 + 3 * x1 - 2 * t0 - t1;
  p.c3 = 2 * x0 - 2 * x1 + t0 + t1;
}

function initCatmullRom(p: Poly, x0: number, x1: number, x2: number, x3: number, tension: number): void {
  initPoly(p, x1, x2, tension * (x2 - x0), tension * (x3 - x1));
}

function initNonuniform(p: Poly, x0: number, x1: number, x2: number, x3: number, dt0: number, dt1: number, dt2: number): void {
  let t1 = (x1 - x0) / dt0 - (x2 - x0) / (dt0 + dt1) + (x2 - x1) / dt1;
  let t2 = (x2 - x1) / dt1 - (x3 - x1) / (dt1 + dt2) + (x3 - x2) / dt2;
  t1 *= dt1;
  t2 *= dt1;
  initPoly(p, x1, x2, t1, t2);
}

const calc = (p: Poly, t: number): number => {
  const t2 = t * t;
  const t3 = t2 * t;
  return p.c0 + p.c1 * t + p.c2 * t2 + p.c3 * t3;
};

const distSq = (a: V3, b: V3): number => {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
};

/**
 * A Catmull-Rom spline through `points` (at least 2), as three.js's `new CatmullRomCurve3(points, closed,
 * curveType, tension)` with the same defaults: centripetal, which never overshoots into cusps or loops between
 * close points; 'chordal' follows the chords more tightly; 'catmullrom' is the uniform spline with `tension`.
 * Open curves start at the first point and end at the last; a closed one returns to the first.
 */
export function catmullRomCurve(points: readonly Vec3Like[], closed = false, curveType: CurveType = 'centripetal', tension = 0.5): CatmullRomCurve {
  if (!Array.isArray(points) || points.length < 2) fail(`catmullRomCurve: points needs at least 2 points, got ${Array.isArray(points) ? points.length : typeof points}`);
  if (curveType !== 'centripetal' && curveType !== 'chordal' && curveType !== 'catmullrom') {
    fail(`catmullRomCurve: curveType is ${String(curveType)}, not 'centripetal', 'chordal' or 'catmullrom'`);
  }
  if (!Number.isFinite(tension)) fail(`catmullRomCurve: tension is ${tension}, not a finite number`);
  const pts: readonly V3[] = Object.freeze(points.map((p, i) => Object.freeze(vec3Of(`catmullRomCurve: points[${i}]`, p)) as V3));
  const px: Poly = { c0: 0, c1: 0, c2: 0, c3: 0 }, py: Poly = { c0: 0, c1: 0, c2: 0, c3: 0 }, pz: Poly = { c0: 0, c1: 0, c2: 0, c3: 0 };
  const isClosed = closed === true;
  return {
    points: pts, closed: isClosed, curveType, tension, arcLengthDivisions: 200,
    getPoint(t: number): [number, number, number] {
      const l = pts.length;
      const p = (l - (isClosed ? 0 : 1)) * t;
      let intPoint = Math.floor(p);
      let weight = p - intPoint;
      if (isClosed) {
        intPoint += intPoint > 0 ? 0 : (Math.floor(Math.abs(intPoint) / l) + 1) * l;
      } else if (weight === 0 && intPoint === l - 1) {
        intPoint = l - 2;
        weight = 1;
      }
      let p0: V3, p3: V3;
      if (isClosed || intPoint > 0) {
        p0 = pts[(intPoint - 1) % l];
      } else {
        // Before the start of an open curve: the second point mirrored through the first.
        p0 = [pts[0][0] - pts[1][0] + pts[0][0], pts[0][1] - pts[1][1] + pts[0][1], pts[0][2] - pts[1][2] + pts[0][2]];
      }
      const p1 = pts[intPoint % l];
      const p2 = pts[(intPoint + 1) % l];
      if (isClosed || intPoint + 2 < l) {
        p3 = pts[(intPoint + 2) % l];
      } else {
        const a = pts[l - 1], b = pts[l - 2];
        p3 = [a[0] - b[0] + a[0], a[1] - b[1] + a[1], a[2] - b[2] + a[2]];
      }
      if (curveType === 'centripetal' || curveType === 'chordal') {
        const pow = curveType === 'chordal' ? 0.5 : 0.25;
        let dt0 = Math.pow(distSq(p0, p1), pow);
        let dt1 = Math.pow(distSq(p1, p2), pow);
        let dt2 = Math.pow(distSq(p2, p3), pow);
        // Repeated points would divide by zero.
        if (dt1 < 1e-4) dt1 = 1.0;
        if (dt0 < 1e-4) dt0 = dt1;
        if (dt2 < 1e-4) dt2 = dt1;
        initNonuniform(px, p0[0], p1[0], p2[0], p3[0], dt0, dt1, dt2);
        initNonuniform(py, p0[1], p1[1], p2[1], p3[1], dt0, dt1, dt2);
        initNonuniform(pz, p0[2], p1[2], p2[2], p3[2], dt0, dt1, dt2);
      } else {
        initCatmullRom(px, p0[0], p1[0], p2[0], p3[0], tension);
        initCatmullRom(py, p0[1], p1[1], p2[1], p3[1], tension);
        initCatmullRom(pz, p0[2], p1[2], p2[2], p3[2], tension);
      }
      return [calc(px, weight), calc(py, weight), calc(pz, weight)];
    },
  };
}

/** A quadratic Bézier curve from v0 to v2 pulled towards v1, as three.js's QuadraticBezierCurve3. */
export function quadraticBezierCurve(v0: Vec3Like, v1: Vec3Like, v2: Vec3Like): Curve {
  const a = vec3Of('quadraticBezierCurve: v0', v0), b = vec3Of('quadraticBezierCurve: v1', v1), c = vec3Of('quadraticBezierCurve: v2', v2);
  const q = (t: number, p0: number, p1: number, p2: number): number => {
    const k = 1 - t;
    return k * k * p0 + 2 * (1 - t) * t * p1 + t * t * p2;
  };
  return {
    arcLengthDivisions: 200,
    getPoint: (t: number): [number, number, number] => [q(t, a[0], b[0], c[0]), q(t, a[1], b[1], c[1]), q(t, a[2], b[2], c[2])],
  };
}

/** A cubic Bézier curve from v0 to v3 with control points v1 and v2, as three.js's CubicBezierCurve3. */
export function cubicBezierCurve(v0: Vec3Like, v1: Vec3Like, v2: Vec3Like, v3: Vec3Like): Curve {
  const a = vec3Of('cubicBezierCurve: v0', v0), b = vec3Of('cubicBezierCurve: v1', v1);
  const c = vec3Of('cubicBezierCurve: v2', v2), d = vec3Of('cubicBezierCurve: v3', v3);
  const cb = (t: number, p0: number, p1: number, p2: number, p3: number): number => {
    const k = 1 - t;
    return k * k * k * p0 + 3 * k * k * t * p1 + 3 * (1 - t) * t * t * p2 + t * t * t * p3;
  };
  return {
    arcLengthDivisions: 200,
    getPoint: (t: number): [number, number, number] => [
      cb(t, a[0], b[0], c[0], d[0]), cb(t, a[1], b[1], c[1], d[1]), cb(t, a[2], b[2], c[2], d[2]),
    ],
  };
}

// ---------------------------------------------------------------------------
// Walking a curve (three's Curve base class)

/** Samples the curve at t and checks the point. */
function sample(curve: Curve, t: number): V3 {
  return vec3Of(`curve.getPoint(${t})`, curve.getPoint(t));
}

/** Cumulative chord lengths at `divisions` + 1 equal steps of t (three's getLengths). */
export function curveLengths(curve: Curve): Float64Array {
  const d = curve.arcLengthDivisions ?? 200;
  if (!(Number.isInteger(d) && d >= 1)) fail(`curve.arcLengthDivisions is ${d}, not an integer from 1`);
  const out = new Float64Array(d + 1);
  let last = sample(curve, 0);
  let sum = 0;
  for (let p = 1; p <= d; p++) {
    const current = sample(curve, p / d);
    sum += Math.sqrt(distSq(current, last));
    out[p] = sum;
    last = current;
  }
  return out;
}

/** The t at which the curve has covered `u` of its length (three's getUtoTmapping). */
export function curveUtoT(lengths: Float64Array, u: number): number {
  const il = lengths.length;
  const target = u * lengths[il - 1];
  let low = 0, high = il - 1, i = 0;
  while (low <= high) {
    i = Math.floor(low + (high - low) / 2);
    const comparison = lengths[i] - target;
    if (comparison < 0) low = i + 1;
    else if (comparison > 0) high = i - 1;
    else { high = i; break; }
  }
  i = high;
  if (lengths[i] === target) return i / (il - 1);
  const before = lengths[i];
  const after = lengths[i + 1];
  return (i + (target - before) / (after - before)) / (il - 1);
}

function normalize(v: V3): V3 {
  const inv = 1 / (Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1);
  v[0] *= inv; v[1] *= inv; v[2] *= inv;
  return v;
}

const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** The unit tangent at t, by central difference (three's getTangent). */
function tangent(curve: Curve, t: number): V3 {
  const delta = 0.0001;
  let t1 = t - delta, t2 = t + delta;
  if (t1 < 0) t1 = 0;
  if (t2 > 1) t2 = 1;
  const a = sample(curve, t1), b = sample(curve, t2);
  return normalize([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
}

/** v rotated about the unit `axis` by `angle`, through three's makeRotationAxis matrix. */
function rotateAbout(v: V3, axis: V3, angle: number): V3 {
  const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  const x = axis[0], y = axis[1], z = axis[2];
  const tx = t * x, ty = t * y;
  const m00 = tx * x + c, m01 = tx * y - s * z, m02 = tx * z + s * y;
  const m10 = tx * y + s * z, m11 = ty * y + c, m12 = ty * z - s * x;
  const m20 = tx * z - s * y, m21 = ty * z + s * x, m22 = t * z * z + c;
  // Vector3.applyMatrix4 divides by w = 1 / (0 · x + 0 · y + 0 · z + 1), which is exactly 1.
  return [m00 * v[0] + m01 * v[1] + m02 * v[2], m10 * v[0] + m11 * v[1] + m12 * v[2], m20 * v[0] + m21 * v[1] + m22 * v[2]];
}

/** Points and frames at `segments` + 1 equal steps of arc length, as three's getPointAt and computeFrenetFrames. */
export interface CurveFrames {
  readonly points: V3[];
  readonly tangents: V3[];
  readonly normals: V3[];
  readonly binormals: V3[];
}

/**
 * Parallel-transport frames along the curve (three's computeFrenetFrames): the first normal is perpendicular to
 * the first tangent, towards the axis on which the tangent is smallest, and each next one is the previous one turned
 * by the change of the tangent, so the frames do not twist; a closed curve spreads the remaining twist evenly.
 */
export function curveFrames(curve: Curve, segments: number, closed: boolean): CurveFrames {
  const lengths = curveLengths(curve);
  const points: V3[] = [], tangents: V3[] = [], normals: V3[] = [], binormals: V3[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = curveUtoT(lengths, i / segments);
    points.push(sample(curve, t));
    tangents.push(tangent(curve, t));
  }
  let min = Number.MAX_VALUE;
  const tx = Math.abs(tangents[0][0]), ty = Math.abs(tangents[0][1]), tz = Math.abs(tangents[0][2]);
  let axis: V3 = [0, 0, 0];
  if (tx <= min) { min = tx; axis = [1, 0, 0]; }
  if (ty <= min) { min = ty; axis = [0, 1, 0]; }
  if (tz <= min) axis = [0, 0, 1];
  const vec = normalize(cross(tangents[0], axis));
  normals.push(cross(tangents[0], vec));
  binormals.push(cross(tangents[0], normals[0]));
  for (let i = 1; i <= segments; i++) {
    let n: V3 = [normals[i - 1][0], normals[i - 1][1], normals[i - 1][2]];
    const v = cross(tangents[i - 1], tangents[i]);
    if (Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) > Number.EPSILON) {
      normalize(v);
      const theta = Math.acos(clamp(dot(tangents[i - 1], tangents[i]), -1, 1));
      n = rotateAbout(n, v, theta);
    }
    normals.push(n);
    binormals.push(cross(tangents[i], n));
  }
  if (closed) {
    let theta = Math.acos(clamp(dot(normals[0], normals[segments]), -1, 1));
    theta /= segments;
    if (dot(tangents[0], cross(normals[0], normals[segments])) > 0) theta = -theta;
    for (let i = 1; i <= segments; i++) {
      normals[i] = rotateAbout(normals[i], tangents[i], theta * i);
      binormals[i] = cross(tangents[i], normals[i]);
    }
  }
  return { points, tangents, normals, binormals };
}
