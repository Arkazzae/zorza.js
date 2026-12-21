// TypeScript traversal of a batch of GPU-layout rays, and the comparison with the GPU's records: every difference is
// put in a class by evaluating the disputed triangle again in double.

import { DETERMINANT_NOISE, INSTANCE_DOUBLES, INSTANCE_IDENTITY, INSTANCE_WORDS, TRIANGLE_WORDS } from '../../src/gi/trace/layout.ts';
import type { TraceScene } from '../../src/gi/trace/scene.ts';
import { ANY_HIT, ORIGIN_FRONT, trace, TraceQuery } from '../../src/gi/trace/traverse.ts';

export interface Expected {
  readonly instance: Int32Array;
  readonly record: Int32Array;
  readonly front: Uint8Array;
  readonly distance: Float64Array;
  /** Nodes visited and triangles tested per ray, when asked for. */
  readonly work: Uint32Array | null;
  readonly milliseconds: number;
}

function toTraceRay(rays: Float32Array, i: number, out: Float64Array): void {
  const at = i * 8;
  out[0] = rays[at]; out[1] = rays[at + 1]; out[2] = rays[at + 2]; out[3] = rays[at + 4];
  out[4] = rays[at + 5]; out[5] = rays[at + 6]; out[6] = rays[at + 7]; out[7] = rays[at + 3];
}

/** The TypeScript answers for the rays the GPU gets. An any-hit answer names the blocker. */
export function expected(scene: TraceScene, rays: Float32Array, any: boolean, work = false): Expected {
  const count = rays.length / 8, query = new TraceQuery(scene), ray = new Float64Array(8);
  const out = {
    instance: new Int32Array(count).fill(-1), record: new Int32Array(count), front: new Uint8Array(count),
    distance: new Float64Array(count), work: work ? new Uint32Array(count * 2) : null, milliseconds: 0,
  };
  const start = performance.now();
  for (let i = 0; i < count; i++) {
    toTraceRay(rays, i, ray);
    if (work) query.counters.fill(0);
    if (trace(scene, ray, query, any ? ANY_HIT : ORIGIN_FRONT)) {
      if (any) {
        out.instance[i] = query.blocker[0]; out.record[i] = query.blocker[1];
      } else {
        out.instance[i] = query.hitWords[0]; out.record[i] = query.hitWords[1]; out.front[i] = query.hitWords[3];
        out.distance[i] = query.hit[0];
      }
    }
    if (work) { out.work![i * 2] = query.counters[0]; out.work![i * 2 + 1] = query.counters[1]; }
  }
  out.milliseconds = performance.now() - start;
  return out;
}

interface Candidate {
  /** Distance to the nearest edge in barycentric units, negative outside. */
  readonly margin: number;
  /** |det| over the sum of its terms, which DETERMINANT_NOISE bounds. */
  readonly ratio: number;
  /** Sine of the angle between the ray and the triangle's plane, in instance space. */
  readonly sine: number;
  readonly t: number;
  readonly doubleAccepts: boolean;
  /**
   * How far f32 rounding can move the hit point, in instance units: 8 rounding units of the coordinates, divided by
   * the sine at which the ray meets the plane.
   */
  readonly uncertainty: number;
  /** The smallest altitude of the triangle, which turns a barycentric margin into a distance. */
  readonly altitude: number;
  /** Length of the ray's direction in instance space, which turns a distance along the ray into instance units. */
  readonly speed: number;
}

/** The double test of traverse.ts on one triangle of one instance. */
export function evaluate(scene: TraceScene, ray: Float64Array, instance: number, record: number): Candidate {
  const x = instance * INSTANCE_DOUBLES, m = scene.instances, triangles = scene.triangles, tr = record * TRIANGLE_WORDS;
  const px = ray[0] - m[x + 9], py = ray[1] - m[x + 10], pz = ray[2] - m[x + 11];
  let ox = px, oy = py, oz = pz, dx = ray[3], dy = ray[4], dz = ray[5];
  if ((scene.instanceWords[instance * INSTANCE_WORDS + 2] & INSTANCE_IDENTITY) === 0) {
    ox = m[x] * px + m[x + 1] * py + m[x + 2] * pz; oy = m[x + 3] * px + m[x + 4] * py + m[x + 5] * pz;
    oz = m[x + 6] * px + m[x + 7] * py + m[x + 8] * pz;
    dx = m[x] * ray[3] + m[x + 1] * ray[4] + m[x + 2] * ray[5]; dy = m[x + 3] * ray[3] + m[x + 4] * ray[4] + m[x + 5] * ray[5];
    dz = m[x + 6] * ray[3] + m[x + 7] * ray[4] + m[x + 8] * ray[5];
  }
  const ax = triangles[tr + 4], ay = triangles[tr + 5], az = triangles[tr + 6];
  const bx = triangles[tr + 8], by = triangles[tr + 9], bz = triangles[tr + 10];
  const cx = dy * bz - dz * by, cy = dz * bx - dx * bz, cz = dx * by - dy * bx;
  const det = ax * cx + ay * cy + az * cz;
  const sx = ox - triangles[tr], sy = oy - triangles[tr + 1], sz = oz - triangles[tr + 2];
  const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
  const u = (sx * cx + sy * cy + sz * cz) / det, v = (dx * qx + dy * qy + dz * qz) / det;
  const t = (bx * qx + by * qy + bz * qz) / det;
  const noise = Math.abs(ax) * (Math.abs(dy * bz) + Math.abs(dz * by)) + Math.abs(ay) * (Math.abs(dz * bx) + Math.abs(dx * bz))
    + Math.abs(az) * (Math.abs(dx * by) + Math.abs(dy * bx));
  const margin = det === 0 ? -Infinity : Math.min(u, v, 1 - u - v);
  const accepts = det !== 0 && margin >= 0 && t > ray[7] && t <= ray[6] && Math.abs(det) > DETERMINANT_NOISE * noise;
  const area = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx), speed = Math.hypot(dx, dy, dz);
  const sine = Math.abs(det) / (speed * area);
  // The coordinates f32 rounds on the way to the test: the instance-space origin and vertex, and the world origin and
  // position whose difference the instance map takes.
  const stretch = Math.hypot(m[x], m[x + 1], m[x + 2], m[x + 3], m[x + 4], m[x + 5], m[x + 6], m[x + 7], m[x + 8]) / Math.sqrt(3);
  const scale = Math.hypot(ox, oy, oz) + Math.hypot(triangles[tr], triangles[tr + 1], triangles[tr + 2])
    + stretch * (Math.hypot(ray[0], ray[1], ray[2]) + Math.hypot(m[x + 9], m[x + 10], m[x + 11]));
  const longest = Math.max(Math.hypot(ax, ay, az), Math.hypot(bx, by, bz), Math.hypot(bx - ax, by - ay, bz - az));
  return {
    margin, ratio: noise > 0 ? Math.abs(det) / noise : 0, sine, t, doubleAccepts: accepts,
    uncertainty: 8 * 2 ** -24 * scale / sine, altitude: area / longest, speed,
  };
}

/**
 * The sine below which a ray counts as grazing a triangle: the f32 rounding of the ray in instance space, a few 1e-7
 * of the scene's few metres, then moves the hit along the plane by up to a few millimetres.
 */
export const GRAZING_SINE = 1e-3;

/** Why the two answers may differ on a triangle they disagree about, or 'unexplained'. */
function reason(candidate: Candidate, ray: Float64Array): string {
  if (candidate.sine < GRAZING_SINE) return 'grazing the plane';
  if (candidate.ratio < 2 ** -16) return 'determinant near its f32 noise';
  if (Math.abs(candidate.margin) * candidate.altitude <= candidate.uncertainty) return 'edge or vertex';
  const limit = Math.min(Math.abs(candidate.t - ray[7]), Math.abs(candidate.t - ray[6]));
  if (limit * candidate.speed <= candidate.uncertainty) return 'at a distance limit (origin on the face)';
  return 'unexplained';
}

export interface Comparison {
  rays: number;
  /** Both hit the same instance and triangle. */
  hitAgree: number;
  missAgree: number;
  /** The GPU missed where TypeScript hit, and the reverse. */
  gpuMiss: number;
  gpuExtra: number;
  /** Both hit, another instance or triangle. */
  otherSurface: number;
  /** Agreeing hits on another side, and those of them on a ray that does not graze the face. */
  sideMismatch: number;
  sideUnexplained: number;
  /** Agreeing hits whose distances differ by more than 1e-5, and those f32 rounding and grazing do not account for. */
  distanceBeyond: number;
  distanceUnexplained: number;
  agreement: number;
  classes: Record<string, number>;
  /** |t_gpu − t_ts| / max(1, t) over agreeing hits. */
  distance: { median: number; p999: number; max: number } | null;
  /** The first unexplained rays. */
  examples: unknown[];
}

export function compare(scene: TraceScene, rays: Float32Array, truth: Expected, words: Uint32Array, floats: Float32Array, any: boolean): Comparison {
  const count = rays.length / 8, ray = new Float64Array(8), differences: number[] = [];
  const out: Comparison = {
    rays: count, hitAgree: 0, missAgree: 0, gpuMiss: 0, gpuExtra: 0, otherSurface: 0, sideMismatch: 0, sideUnexplained: 0, distanceBeyond: 0, distanceUnexplained: 0, agreement: 0,
    classes: {}, distance: null, examples: [],
  };
  const note = (name: string, i: number, detail: unknown): void => {
    out.classes[name] = (out.classes[name] ?? 0) + 1;
    if (name === 'unexplained' && out.examples.length < 5) {
      const gpu = [floats[i * 8], floats[i * 8 + 1], floats[i * 8 + 2], words[i * 8 + 3] | 0, words[i * 8 + 4]];
      out.examples.push({ i, ray: Array.from(rays.subarray(i * 8, i * 8 + 8)), gpu, ts: [truth.distance[i], truth.instance[i], truth.record[i]], detail });
    }
  };
  for (let i = 0; i < count; i++) {
    const at = i * 8, gi = words[at + 3] | 0, gr = words[at + 4], ti = truth.instance[i], tr = truth.record[i];
    if (gi < 0 && ti < 0) { out.missAgree++; continue; }
    // A shadow ray's answer is whether it is blocked: which blocker it met is the traversal order's.
    const same = gi >= 0 && ti >= 0 && (any || (gi === ti && gr === tr));
    if (same) {
      out.hitAgree++;
      if (!any) {
        const t = truth.distance[i];
        const difference = Math.abs(floats[at] - t) / Math.max(1, t);
        differences.push(difference);
        if (difference > 1e-5) {
          out.distanceBeyond++;
          toTraceRay(rays, i, ray);
          const c = evaluate(scene, ray, gi, gr);
          if (c.sine >= GRAZING_SINE && Math.abs(floats[at] - t) * c.speed > c.uncertainty) out.distanceUnexplained++;
        }
        if (words[at + 6] !== truth.front[i]) {
          out.sideMismatch++;
          toTraceRay(rays, i, ray);
          if (evaluate(scene, ray, gi, gr).sine >= GRAZING_SINE) out.sideUnexplained++;
        }
      }
      continue;
    }
    toTraceRay(rays, i, ray);
    if (gi < 0) {
      out.gpuMiss++;
      const c = evaluate(scene, ray, ti, tr);
      note(reason(c, ray), i, c);
    } else if (ti < 0) {
      out.gpuExtra++;
      const c = evaluate(scene, ray, gi, gr);
      note(reason(c, ray), i, c);
    } else {
      out.otherSurface++;
      const a = evaluate(scene, ray, gi, gr), b = evaluate(scene, ray, ti, tr);
      const apart = Math.abs(a.t - b.t);
      // Within f32 resolution: 16 rounding units of the distance, or of the coordinates the point comes from.
      if (apart <= 2 ** -20 * Math.max(1, Math.abs(b.t)) || apart * b.speed <= Math.max(a.uncertainty, b.uncertainty)) note('equal distance (tie, coincident or shared edge)', i, [a, b]);
      else {
        // Either the GPU took a nearer surface that TypeScript rejects, or it passed over TypeScript's.
        note(reason(floats[at] < truth.distance[i] ? a : b, ray), i, [a, b]);
      }
    }
  }
  out.agreement = (out.hitAgree + out.missAgree) / count;
  if (differences.length > 0) {
    const sorted = Float64Array.from(differences).sort();
    out.distance = { median: sorted[sorted.length >> 1], p999: sorted[Math.floor(sorted.length * 0.999)], max: sorted[sorted.length - 1] };
  }
  return out;
}
