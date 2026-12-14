// Load-time spline evaluation and arc-length frames for swept meshes.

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

function blend(a: V3, b: V3, t: number): V3 {
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])];
}

function difference(a: V3, b: V3): V3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot(a: V3, b: V3): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a: V3, b: V3): V3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function unit(v: V3): V3 {
  const size = Math.sqrt(dot(v, v)) || 1;
  return [v[0] / size, v[1] / size, v[2] / size];
}

/** Precompute the two Hermite tangents of each interval in its local time. */
export function catmullRomCurve(points: readonly Vec3Like[], closed = false, curveType: CurveType = 'centripetal', tension = 0.5): CatmullRomCurve {
  if (!Array.isArray(points) || points.length < 2) fail(`catmullRomCurve: points needs at least 2 points`);
  if (!['centripetal', 'chordal', 'catmullrom'].includes(curveType)) fail(`catmullRomCurve: curveType is ${curveType}`);
  if (!Number.isFinite(tension)) fail(`catmullRomCurve: tension is ${tension}, not a finite number`);
  const knots = points.map((point, i) => vec3Of(`catmullRomCurve: points[${i}]`, point));
  closed = closed === true;
  const last = knots.length - 1;
  const control = closed
    ? [knots[last], ...knots, knots[0], knots[1]]
    : [blend(knots[0], knots[1], -1), ...knots, blend(knots[last], knots[last - 1], -1)];
  const edges = control.slice(1).map((point, i) => difference(point, control[i]));
  const steps = edges.map(edge => Math.pow(dot(edge, edge), curveType === 'chordal' ? 0.5 : 0.25));
  const spans = closed ? knots.length : last;
  const derivatives = Array.from({ length: spans }, (_, i) => {
    const middle = steps[i + 1] < 1e-4 ? 1 : steps[i + 1];
    const tangent = (edge: number): V3 => {
      const other = steps[edge] < 1e-4 ? middle : steps[edge];
      const result: V3 = [0, 0, 0];
      for (let k = 0; k < 3; k++) {
        const a = edges[edge][k], b = edges[i + 1][k];
        result[k] = curveType === 'catmullrom' ? tension * (a + b)
          : (a * middle * (middle / other) + b * other) / (middle + other);
      }
      return result;
    };
    return [tangent(i), tangent(i + 2)];
  });
  return {
    points: Object.freeze(knots.map(point => Object.freeze(point))), closed, curveType, tension, arcLengthDivisions: 200,
    getPoint(t) {
      const position = (closed ? t - Math.floor(t) : t) * spans;
      const i = Math.max(0, Math.min(spans - 1, Math.floor(position)));
      const u = position - i, v = 1 - u;
      const start = control[i + 1], end = control[i + 2], [incoming, outgoing] = derivatives[i];
      const point: V3 = [0, 0, 0];
      for (let k = 0; k < 3; k++) {
        point[k] = v * v * ((1 + 2 * u) * start[k] + u * incoming[k])
          + u * u * ((1 + 2 * v) * end[k] - v * outgoing[k]);
      }
      return point;
    },
  };
}

/** De Casteljau interpolation of a control polygon. */
function bezier(name: string, controls: Vec3Like[]): Curve {
  const polygon = controls.map((p, i) => vec3Of(`${name}: v${i}`, p));
  return {
    arcLengthDivisions: 200,
    getPoint(t) {
      const row = polygon.slice();
      for (let size = row.length - 1; size > 0; size--) {
        for (let i = 0; i < size; i++) row[i] = blend(row[i], row[i + 1], t);
      }
      return row[0];
    },
  };
}

export function quadraticBezierCurve(v0: Vec3Like, v1: Vec3Like, v2: Vec3Like): Curve {
  return bezier('quadraticBezierCurve', [v0, v1, v2]);
}

export function cubicBezierCurve(v0: Vec3Like, v1: Vec3Like, v2: Vec3Like, v3: Vec3Like): Curve {
  return bezier('cubicBezierCurve', [v0, v1, v2, v3]);
}

const sample = (curve: Curve, t: number): V3 => vec3Of(`curve.getPoint(${t})`, curve.getPoint(t));

export function curveLengths(curve: Curve): Float64Array {
  const segments = curve.arcLengthDivisions ?? 200;
  if (!Number.isInteger(segments) || segments < 1) fail(`curve.arcLengthDivisions is ${segments}, not an integer from 1`);
  const distance = new Float64Array(segments + 1);
  let previous = sample(curve, 0);
  for (let i = 1; i < distance.length; i++) {
    const point = sample(curve, i / segments);
    const chord = difference(point, previous);
    distance[i] = distance[i - 1] + Math.sqrt(dot(chord, chord));
    previous = point;
  }
  return distance;
}

export function curveUtoT(lengths: Float64Array, u: number): number {
  const segments = lengths.length - 1, target = u * lengths[segments];
  if (u <= 0 || target === 0) return 0;
  if (u >= 1) return 1;
  let a = 0, b = segments;
  while (b - a > 1) {
    const mid = (a + b) >>> 1;
    if (lengths[mid] < target) a = mid;
    else b = mid;
  }
  return (a + (target - lengths[a]) / (lengths[b] - lengths[a])) / segments;
}

export interface CurveFrames {
  readonly points: V3[];
  readonly tangents: V3[];
  readonly normals: V3[];
  readonly binormals: V3[];
  /** The curve's length, as its arcLengthDivisions measure it. */
  readonly length: number;
}

/** Transport the normal by the shortest rotation between successive tangents.
 * Two reflections, in the old tangent and the bisector, realise that rotation. */
export function curveFrames(curve: Curve, segments: number, closed: boolean): CurveFrames {
  const lengths = curveLengths(curve);
  const points: V3[] = [], tangents: V3[] = [], normals: V3[] = [], binormals: V3[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = curveUtoT(lengths, i / segments);
    points.push(sample(curve, t));
    const a = sample(curve, Math.max(0, t - 0.0001)), b = sample(curve, Math.min(1, t + 0.0001));
    const forward = unit(difference(b, a));
    tangents.push(forward);
    if (i === 0) {
      const axis: V3 = [0, 0, 0];
      let least = 2;
      for (let k = 1; k >= 0; k--) if (Math.abs(forward[k]) < Math.abs(forward[least])) least = k;
      axis[least] = -1;
      const projection = dot(axis, forward);
      const perpendicular: V3 = [axis[0] - forward[0] * projection, axis[1] - forward[1] * projection, axis[2] - forward[2] * projection];
      normals.push(dot(forward, forward) === 0 ? [0, 0, 0] : unit(perpendicular));
    } else {
      const half = unit(blend(tangents[i - 1], forward, 0.5));
      const n = normals[i - 1], projection = 2 * dot(n, half);
      normals.push(unit(difference(n, blend([0, 0, 0], half, projection))));
    }
    binormals.push(cross(forward, normals[i]));
  }
  if (closed) {
    const turn = cross(normals[segments], normals[0]);
    const angleBetween = Math.atan2(Math.sqrt(dot(turn, turn)), dot(normals[0], normals[segments]));
    const twist = dot(tangents[0], turn) < 0 ? -angleBetween : angleBetween;
    for (let i = 1; i <= segments; i++) {
      const angle = twist * i / segments, n = normals[i], b = binormals[i];
      normals[i] = [0, 1, 2].map(k => n[k] * Math.cos(angle) + b[k] * Math.sin(angle)) as V3;
      binormals[i] = cross(tangents[i], normals[i]);
    }
  }
  return { points, tangents, normals, binormals, length: lengths[lengths.length - 1] };
}
