// Finite-volume clipping. A cut by one face uses the analytic plane path.
// At an intersection of several faces, integrate vertical chords through the
// shape over the clipped footprint. No broad-phase proxies are changed.

import { quatToMat3 } from './math.ts';
import { rayDisplacedShape } from './queries.ts';
import { SHAPE_BOX, type Shape } from './shapes.ts';
import { SUB_AREA, SUB_VOLUME, SUB_X, SUB_Y, SUB_Z, SUBMERGED_SIZE, submergedPlane } from './submerged.ts';
import { SURFACE_Y, type SurfaceSampler } from './water-surface.ts';

const nodes = new Float64Array([
  -0.9602898564975363, -0.7966664774136267, -0.5255324099163290, -0.1834346424956498,
  0.1834346424956498, 0.5255324099163290, 0.7966664774136267, 0.9602898564975363,
]);
const weights = new Float64Array([
  0.1012285362903763, 0.2223810344533745, 0.3137066458778873, 0.3626837833783620,
  0.3626837833783620, 0.3137066458778873, 0.2223810344533745, 0.1012285362903763,
]);

export class BoundedSubmersion {
  private readonly basis = new Float64Array(9);
  readonly shapeBounds = new Float64Array(6);
  private readonly clipped = new Float64Array(6);
  private readonly plane = new Float64Array(4);
  private readonly ray = new Float64Array(6);
  private readonly distance = new Float64Array(1);

  /** Bounds in world axes relative to the shape origin. */
  prepare(shape: Shape, pose: Float64Array): void {
    const m = this.basis, a = shape.localAabb, box = this.shapeBounds;
    quatToMat3(pose, 3, m, 0);
    for (let axis = 0; axis < 3; axis++) {
      let low = 0, high = 0;
      for (let k = 0; k < 3; k++) {
        const x = m[3 * axis + k] * a[k], y = m[3 * axis + k] * a[k + 3];
        low += Math.min(x, y); high += Math.max(x, y);
      }
      box[axis] = low; box[axis + 3] = high;
    }
  }

  box(shape: Shape, origin: Float64Array, volumes: Float64Array, o: number, out: Float64Array): void {
    out.fill(0, 0, SUBMERGED_SIZE);
    const shapeBounds = this.shapeBounds, clipped = this.clipped, m = this.basis;
    let cut = -1, count = 0;
    for (let k = 0; k < 3; k++) {
      const lo = volumes[o + k] - origin[k], hi = volumes[o + k + 3] - origin[k];
      const min = shapeBounds[k], max = shapeBounds[k + 3];
      if (lo >= max || hi <= min) return;
      if (lo > min) { count++; cut = k; }
      if (hi < max) { count++; cut = k + 3; }
      clipped[k] = Math.max(lo, min);
      clipped[k + 3] = Math.min(hi, max);
    }
    if (count < 2) {
      // With no clipping faces, the upper Y plane covers the whole shape.
      const face = cut < 0 ? 4 : cut, k = 3 * (face % 3), sign = face >= 3 ? 1 : -1;
      const plane = this.plane;
      plane[0] = sign * m[k]; plane[1] = sign * m[k + 1]; plane[2] = sign * m[k + 2];
      plane[3] = sign * (volumes[o + face] - origin[face % 3]);
      submergedPlane(shape, plane, out);
      if (face !== 4) out[SUB_AREA] = 0;
      return;
    }
    if (shape.type === SHAPE_BOX && (
      (Math.abs(m[0]) === 1 || Math.abs(m[1]) === 1 || Math.abs(m[2]) === 1)
      && (Math.abs(m[3]) === 1 || Math.abs(m[4]) === 1 || Math.abs(m[5]) === 1)
      && (Math.abs(m[6]) === 1 || Math.abs(m[7]) === 1 || Math.abs(m[8]) === 1)
    )) {
      const area = (clipped[3] - clipped[0]) * (clipped[5] - clipped[2]);
      const x = 0.5 * (clipped[0] + clipped[3]), y = 0.5 * (clipped[1] + clipped[4]), z = 0.5 * (clipped[2] + clipped[5]);
      out[SUB_VOLUME] = area * (clipped[4] - clipped[1]);
      out[SUB_X] = m[0] * x + m[3] * y + m[6] * z;
      out[SUB_Y] = m[1] * x + m[4] * y + m[7] * z;
      out[SUB_Z] = m[2] * x + m[5] * y + m[8] * z;
      out[SUB_AREA] = clipped[4] < shapeBounds[4] ? area : 0;
      return;
    }
    this.integrate(shape, out, origin, null, 1);
  }

  containsFootprint(origin: Float64Array, bounds: Float64Array, o: number): boolean {
    const b = this.shapeBounds;
    return origin[0] + b[0] >= bounds[o] && origin[0] + b[3] <= bounds[o + 3]
      && origin[2] + b[2] >= bounds[o + 2] && origin[2] + b[5] <= bounds[o + 5];
  }

  /** Integrates columns below a curved surface across disjoint footprint slices. */
  surface(
    shape: Shape, origin: Float64Array, bounds: Float64Array, o: number, sampler: SurfaceSampler, slices: number, out: Float64Array,
  ): void {
    out.fill(0, 0, SUBMERGED_SIZE);
    const b = this.shapeBounds, clipped = this.clipped;
    clipped.set(b);
    if (o >= 0) {
      clipped[0] = Math.max(b[0], bounds[o] - origin[0]);
      clipped[2] = Math.max(b[2], bounds[o + 2] - origin[2]);
      clipped[3] = Math.min(b[3], bounds[o + 3] - origin[0]);
      clipped[5] = Math.min(b[5], bounds[o + 5] - origin[2]);
      if (clipped[0] >= clipped[3] || clipped[2] >= clipped[5]) return;
    }
    this.integrate(shape, out, origin, sampler, slices);
  }

  private integrate(shape: Shape, out: Float64Array, origin: Float64Array, sampler: SurfaceSampler | null, slices: number): void {
    const m = this.basis, b = this.clipped, ray = this.ray, distance = this.distance;
    const bottom = this.shapeBounds[1], top = this.shapeBounds[4];
    const width = b[3] - b[0], depth = b[5] - b[2];
    const alongX = width >= depth;
    const hx = width * 0.5 / (alongX ? slices : 1), hz = depth * 0.5 / (alongX ? 1 : slices);
    let volume = 0, area = 0, mx = 0, my = 0, mz = 0;
    for (let s = 0; s < slices; s++) {
      const cx = b[0] + hx * (1 + (alongX ? 2 * s : 0));
      const cz = b[2] + hz * (1 + (alongX ? 0 : 2 * s));
      for (let iz = 0; iz < nodes.length; iz++) {
        const z = cz + hz * nodes[iz], wz = hz * weights[iz];
        for (let ix = 0; ix < nodes.length; ix++) {
          const x = cx + hx * nodes[ix];
          const nx = m[0] * x + m[6] * z, ny = m[1] * x + m[7] * z, nz = m[2] * x + m[8] * z;
          const ax = m[3], ay = m[4], az = m[5];
          ray[0] = nx + ax * bottom; ray[1] = ny + ay * bottom; ray[2] = nz + az * bottom;
          ray[3] = ax; ray[4] = ay; ray[5] = az;
          if (!rayDisplacedShape(shape, ray, distance)) continue;
          const lower = bottom + distance[0];
          ray[0] = nx + ax * top; ray[1] = ny + ay * top; ray[2] = nz + az * top;
          ray[3] = -ax; ray[4] = -ay; ray[5] = -az;
          if (!rayDisplacedShape(shape, ray, distance)) continue;
          const upper = top - distance[0];
          let surface = b[4];
          if (sampler) {
            sampler.at[0] = origin[0] + x; sampler.at[1] = origin[2] + z;
            sampler.sample();
            surface = sampler.result[SURFACE_Y] - origin[1];
          }
          const lo = Math.max(b[1], lower), hi = Math.min(surface, upper);
          if (hi <= lo) continue;
          const weight = hx * weights[ix] * wz, wet = (hi - lo) * weight;
          volume += wet;
          mx += wet * x; my += wet * (lo + hi) * 0.5; mz += wet * z;
          if (surface < upper) area += weight;
        }
      }
    }
    if (volume === 0) return;
    const inv = 1 / volume;
    out[SUB_VOLUME] = Math.min(volume, shape.volume);
    out[SUB_X] = (m[0] * mx + m[3] * my + m[6] * mz) * inv;
    out[SUB_Y] = (m[1] * mx + m[4] * my + m[7] * mz) * inv;
    out[SUB_Z] = (m[2] * mx + m[5] * my + m[8] * mz) * inv;
    out[SUB_AREA] = area;
  }
}
