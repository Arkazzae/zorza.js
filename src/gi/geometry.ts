import { fail } from '../core/assert.ts';
import type { DiffuseGiMesh, DiffuseGiVec3 } from './types.ts';

const ZERO: DiffuseGiVec3 = [0, 0, 0];

// The per-frame setters must not allocate in any tier. V8's Maglev passes the argument of Math.fround and
// Number.isFinite boxed, and Math.hypot boxes every argument and allocates a scratch array even in TurboFan code, so
// these paths use comparisons and the helper below instead.

/** Math.fround(v) is finite exactly when |v| < 2^128 − 2^103, the midpoint that rounds up to float32 infinity. */
export const FLOAT32_LIMIT = 3.4028235677973366e38;

/**
 * Writes Math.hypot of v[0] … v[count − 1] to v[count] with V8's own algorithm (scale by the largest magnitude, then a
 * Kahan sum of squares in argument order), so the result keeps the bits Math.hypot gave the producer on V8. Zero means
 * all inputs are zero; a NaN or infinite input yields NaN.
 */
export function hypotInto(v: Float64Array, count: number): void {
  let max = 0;
  for (let i = 0; i < count; i++) {
    const magnitude = Math.abs(v[i]);
    if (magnitude > max) max = magnitude;
  }
  let sum = 0, compensation = 0;
  if (max > 0) {
    for (let i = 0; i < count; i++) {
      const n = Math.abs(v[i]) / max, summand = n * n - compensation, preliminary = sum + summand;
      compensation = (preliminary - sum) - summand;
      sum = preliminary;
    }
  }
  v[count] = Math.sqrt(sum) * max;
}

export function vector(value: ArrayLike<number>, name: string, low = -Infinity, high = Infinity): DiffuseGiVec3 {
  if (value.length !== 3) fail(`GI ${name} must have three components`);
  const result = [value[0], value[1], value[2]] as const;
  if (!result.every(v => Number.isFinite(Math.fround(v)) && v >= low && v <= high)) fail(`GI ${name} contains an invalid component`);
  return result;
}

export class DiffuseMesh {
  readonly triangles: Float64Array;
  readonly normals: Float64Array;
  readonly albedo: DiffuseGiVec3;
  /** Written in place by setMeshEmission. */
  readonly emission: Float64Array;
  readonly doubleSided: boolean;
  readonly float32Positions: boolean;
  readonly position = new Float64Array(3);
  readonly rotation = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  rotated = false;
  readonly #quaternion = new Float64Array(5);

  constructor(input: DiffuseGiMesh) {
    this.albedo = vector(input.albedo, 'albedo', 0, 1);
    this.emission = Float64Array.from(vector(input.emission ?? ZERO, 'emission', 0));
    this.doubleSided = input.doubleSided === true;
    this.float32Positions = Object.prototype.toString.call(input.positions) === '[object Float32Array]';
    const positions = Float64Array.from(input.positions);
    // The tracing core keeps f32 edges between vertices, which stay finite below 2^126 (trace/bottom.ts).
    if (!positions.every(value => value > -(2 ** 126) && value < 2 ** 126)) fail('GI mesh positions must be finite and below 2^126 in magnitude');
    const indices = new Int32Array(input.indices.length);
    for (let i = 0; i < indices.length; i++) {
      const index = input.indices[i];
      if (!Number.isInteger(index) || index < 0 || index * 3 >= positions.length) fail('GI mesh index is outside the vertex array');
      indices[i] = index;
    }
    const triangles = this.triangles = new Float64Array(indices.length * 3);
    const normals = this.normals = new Float64Array(indices.length);
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3, offset = i * 3;
      for (let axis = 0; axis < 3; axis++) {
        const origin = positions[a + axis];
        triangles[offset + axis] = origin;
        triangles[offset + 3 + axis] = positions[b + axis] - origin;
        triangles[offset + 6 + axis] = positions[c + axis] - origin;
      }
      const ux = triangles[offset + 3], uy = triangles[offset + 4], uz = triangles[offset + 5];
      const vx = triangles[offset + 6], vy = triangles[offset + 7], vz = triangles[offset + 8];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const length = Math.hypot(nx, ny, nz);
      if (length === 0) fail('GI mesh contains a degenerate triangle');
      normals[i] = nx / length; normals[i + 1] = ny / length; normals[i + 2] = nz / length;
    }
    this.setTransform(input.position ?? ZERO, input.rotation);
  }

  /** Runs per frame for a moving mesh: validate into locals and commit into owned storage without allocating. */
  setTransform(position: ArrayLike<number>, rotation?: ArrayLike<number>): void {
    if (position.length !== 3) fail('GI mesh position must have three components');
    const px = position[0], py = position[1], pz = position[2];
    if (!(px > -FLOAT32_LIMIT && px < FLOAT32_LIMIT && py > -FLOAT32_LIMIT && py < FLOAT32_LIMIT && pz > -FLOAT32_LIMIT && pz < FLOAT32_LIMIT)) {
      fail('GI mesh position contains an invalid component');
    }
    if (rotation !== undefined) {
      if (rotation.length !== 4) fail('GI mesh rotation must contain four quaternion components');
      const q = this.#quaternion;
      q[0] = rotation[0]; q[1] = rotation[1]; q[2] = rotation[2]; q[3] = rotation[3];
      // A NaN or infinite component leaves a NaN length, and all zeros a zero length.
      hypotInto(q, 4);
      const length = q[4];
      if (!(length > 0 && length < Infinity)) fail('GI mesh rotation must be a nonzero finite quaternion');
      const x = q[0] / length, y = q[1] / length, z = q[2] / length, w = q[3] / length;
      this.rotated = x !== 0 || y !== 0 || z !== 0;
      const r = this.rotation;
      r[0] = 1 - 2 * (y * y + z * z); r[1] = 2 * (x * y - z * w); r[2] = 2 * (x * z + y * w);
      r[3] = 2 * (x * y + z * w); r[4] = 1 - 2 * (x * x + z * z); r[5] = 2 * (y * z - x * w);
      r[6] = 2 * (x * z - y * w); r[7] = 2 * (y * z + x * w); r[8] = 1 - 2 * (x * x + y * y);
    }
    const p = this.position;
    p[0] = px; p[1] = py; p[2] = pz;
  }
}
