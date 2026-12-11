import { fail } from '../core/assert.ts';
import { buildTriangleBvh, type TriangleBvh } from '../core/triangle-bvh.ts';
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
  readonly tree: TriangleBvh;
  readonly triangles: Float64Array;
  readonly normals: Float64Array;
  readonly albedo: DiffuseGiVec3;
  readonly emission: DiffuseGiVec3;
  readonly doubleSided: boolean;
  readonly position = new Float64Array(3);
  readonly rotation = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  rotated = false;
  readonly #quaternion = new Float64Array(5);

  constructor(input: DiffuseGiMesh) {
    this.albedo = vector(input.albedo, 'albedo', 0, 1);
    this.emission = vector(input.emission ?? ZERO, 'emission', 0);
    this.doubleSided = input.doubleSided === true;
    const positions = Float64Array.from(input.positions);
    if (!positions.every(value => Number.isFinite(Math.fround(value)))) fail('GI mesh positions must be finite');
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
    this.tree = buildTriangleBvh(positions, indices, 4);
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

function hitsBox(boxes: Float64Array, box: number, x: number, y: number, z: number,
  dx: number, dy: number, dz: number, near: number, far: number): boolean {
  // Keep the slab divisions and the inclusive interval used by the original traversal. crossesMeshBox repeats this
  // body for the root box: change both together.
  const minX = boxes[box], maxX = boxes[box + 3];
  if (dx === 0) {
    if (x < minX || x > maxX) return false;
  } else {
    const a = (minX - x) / dx, b = (maxX - x) / dx;
    near = Math.max(near, dx > 0 ? a : b); far = Math.min(far, dx > 0 ? b : a);
    if (near > far) return false;
  }
  const minY = boxes[box + 1], maxY = boxes[box + 4];
  if (dy === 0) {
    if (y < minY || y > maxY) return false;
  } else {
    const a = (minY - y) / dy, b = (maxY - y) / dy;
    near = Math.max(near, dy > 0 ? a : b); far = Math.min(far, dy > 0 ? b : a);
    if (near > far) return false;
  }
  const minZ = boxes[box + 2], maxZ = boxes[box + 5];
  if (dz === 0) return z >= minZ && z <= maxZ;
  const a = (minZ - z) / dz, b = (maxZ - z) / dz;
  return Math.max(near, dz > 0 ? a : b) <= Math.min(far, dz > 0 ? b : a);
}

/**
 * Whether the ray's interval from its minimum distance to `bound[0]` meets the root box of `mesh` placed at the pose
 * stored in `poses` (position at `offset`, rotation at `offset + 3`). The arithmetic is trace's own root test at that
 * pose, bit for bit, so a false result proves that trace would skip the mesh for any closest distance up to the bound.
 * It takes no double argument and makes no call, because V8 boxes the doubles of a call it does not inline, and
 * whether it inlines this one depends on the feedback the producer happened to collect first.
 */
export function crossesMeshBox(mesh: DiffuseMesh, poses: Float64Array, offset: number, rotated: boolean,
  ray: Float64Array, bound: Float64Array): boolean {
  const wx = ray[3], wy = ray[4], wz = ray[5];
  const x0 = ray[0] - poses[offset], y0 = ray[1] - poses[offset + 1], z0 = ray[2] - poses[offset + 2];
  let x = x0, y = y0, z = z0, dx = wx, dy = wy, dz = wz;
  if (rotated) {
    const r = offset + 3;
    x = poses[r] * x0 + poses[r + 3] * y0 + poses[r + 6] * z0;
    y = poses[r + 1] * x0 + poses[r + 4] * y0 + poses[r + 7] * z0;
    z = poses[r + 2] * x0 + poses[r + 5] * y0 + poses[r + 8] * z0;
    dx = poses[r] * wx + poses[r + 3] * wy + poses[r + 6] * wz;
    dy = poses[r + 1] * wx + poses[r + 4] * wy + poses[r + 7] * wz;
    dz = poses[r + 2] * wx + poses[r + 5] * wy + poses[r + 8] * wz;
  }
  // hitsBox's body for box 0, operation for operation.
  const boxes = mesh.tree.nodeBox;
  let near = ray[7], far = bound[0];
  const minX = boxes[0], maxX = boxes[3];
  if (dx === 0) {
    if (x < minX || x > maxX) return false;
  } else {
    const a = (minX - x) / dx, b = (maxX - x) / dx;
    near = Math.max(near, dx > 0 ? a : b); far = Math.min(far, dx > 0 ? b : a);
    if (near > far) return false;
  }
  const minY = boxes[1], maxY = boxes[4];
  if (dy === 0) {
    if (y < minY || y > maxY) return false;
  } else {
    const a = (minY - y) / dy, b = (maxY - y) / dy;
    near = Math.max(near, dy > 0 ? a : b); far = Math.min(far, dy > 0 ? b : a);
    if (near > far) return false;
  }
  const minZ = boxes[2], maxZ = boxes[5];
  if (dz === 0) return z >= minZ && z <= maxZ;
  const a = (minZ - z) / dz, b = (maxZ - z) / dz;
  return Math.max(near, dz > 0 ? a : b) <= Math.min(far, dz > 0 ? b : a);
}

/** Reusable closest-hit traversal. Rigid transforms preserve the distance along the ray. */
export class DiffuseRayQuery {
  readonly #stack = new Int32Array(64);
  readonly #localRay = new Float64Array(8);
  distance = Infinity;
  triangle = -1;
  mesh = -1;
  front = false;

  /**
   * Trace from reusable storage in the order origin, direction, maximum and minimum distance, then the back-face skin.
   * A back face at a distance up to the skin is passed through, so an origin within the skin of a face counts as lying
   * on its front side: with a negative minimum, that face's front then stops the rays entering its back half-space.
   * A missing skin (an eight-element ray) or minus infinity accepts every face beyond the minimum.
   */
  trace(meshes: readonly DiffuseMesh[], ray: Float64Array, any: boolean): boolean {
    const ox = ray[0], oy = ray[1], oz = ray[2], dx = ray[3], dy = ray[4], dz = ray[5], minimum = ray[7];
    const skin = ray.length > 8 ? ray[8] : -Infinity;
    this.distance = ray[6];
    this.mesh = -1;
    for (let index = 0; index < meshes.length; index++) {
      const item = meshes[index], p = item.position, r = item.rotation;
      const x = ox - p[0], y = oy - p[1], z = oz - p[2];
      let localX = x, localY = y, localZ = z, localDx = dx, localDy = dy, localDz = dz;
      if (item.rotated) {
        localX = r[0] * x + r[3] * y + r[6] * z;
        localY = r[1] * x + r[4] * y + r[7] * z;
        localZ = r[2] * x + r[5] * y + r[8] * z;
        localDx = r[0] * dx + r[3] * dy + r[6] * dz;
        localDy = r[1] * dx + r[4] * dy + r[7] * dz;
        localDz = r[2] * dx + r[5] * dy + r[8] * dz;
      }
      if (!hitsBox(item.tree.nodeBox, 0, localX, localY, localZ, localDx, localDy, localDz, minimum, this.distance)) continue;
      const local = this.#localRay;
      local[0] = localX; local[1] = localY; local[2] = localZ;
      local[3] = localDx; local[4] = localDy; local[5] = localDz; local[6] = minimum; local[7] = skin;
      const hit = this.#visit(item, local, any);
      if (hit) {
        this.mesh = index;
        if (any) return true;
      }
    }
    return this.mesh !== -1;
  }

  /**
   * Sets the result to a closest hit found earlier by trace on the same ray, with the mesh at the same pose. The local
   * ray and the triangle's distance use trace's arithmetic in the same order, so the distance has the same bits.
   */
  replay(meshes: readonly DiffuseMesh[], ray: Float64Array, mesh: number, triangle: number, front: boolean): void {
    const item = meshes[mesh], p = item.position, r = item.rotation;
    const x0 = ray[0] - p[0], y0 = ray[1] - p[1], z0 = ray[2] - p[2];
    let x = x0, y = y0, z = z0, dx = ray[3], dy = ray[4], dz = ray[5];
    if (item.rotated) {
      x = r[0] * x0 + r[3] * y0 + r[6] * z0;
      y = r[1] * x0 + r[4] * y0 + r[7] * z0;
      z = r[2] * x0 + r[5] * y0 + r[8] * z0;
      const wx = ray[3], wy = ray[4], wz = ray[5];
      dx = r[0] * wx + r[3] * wy + r[6] * wz;
      dy = r[1] * wx + r[4] * wy + r[7] * wz;
      dz = r[2] * wx + r[5] * wy + r[8] * wz;
    }
    const triangles = item.triangles, offset = triangle * 9;
    const ax = triangles[offset + 3], ay = triangles[offset + 4], az = triangles[offset + 5];
    const bx = triangles[offset + 6], by = triangles[offset + 7], bz = triangles[offset + 8];
    const px = dy * bz - dz * by;
    const py = dz * bx - dx * bz;
    const pz = dx * by - dy * bx;
    const det = ax * px + ay * py + az * pz;
    const sx = x - triangles[offset], sy = y - triangles[offset + 1], sz = z - triangles[offset + 2];
    const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
    this.distance = (bx * qx + by * qy + bz * qz) / det;
    this.mesh = mesh; this.triangle = triangle; this.front = front;
  }

  #visit(mesh: DiffuseMesh, local: Float64Array, any: boolean): boolean {
    const x = local[0], y = local[1], z = local[2], dx = local[3], dy = local[4], dz = local[5], minimum = local[6], skin = local[7];
    const { nodeBox, nodeA, nodeB, triOrder } = mesh.tree, { triangles } = mesh, stack = this.#stack;
    let size = 1, found = false;
    stack[0] = 0;
    while (size > 0) {
      const node = stack[--size], box = node * 6;
      if (node !== 0 && !hitsBox(nodeBox, box, x, y, z, dx, dy, dz, minimum, this.distance)) continue;
      const branch = nodeA[node];
      if (branch >= 0) {
        stack[size++] = nodeB[node];
        stack[size++] = branch;
        continue;
      }
      const first = -1 - branch;
      for (let i = first; i < first + nodeB[node]; i++) {
        const triangle = triOrder[i], offset = triangle * 9;
        const ax = triangles[offset + 3], ay = triangles[offset + 4], az = triangles[offset + 5];
        const bx = triangles[offset + 6], by = triangles[offset + 7], bz = triangles[offset + 8];
        const px = dy * bz - dz * by;
        const py = dz * bx - dx * bz;
        const pz = dx * by - dy * bx;
        const det = ax * px + ay * py + az * pz;
        if (det === 0) continue;
        const sx = x - triangles[offset], sy = y - triangles[offset + 1], sz = z - triangles[offset + 2];
        const u = (sx * px + sy * py + sz * pz) / det;
        if (u < 0 || u > 1) continue;
        const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
        const v = (dx * qx + dy * qy + dz * qz) / det;
        if (v < 0 || u + v > 1) continue;
        const t = (bx * qx + by * qy + bz * qz) / det;
        if (!(t > minimum && t < this.distance) || (det < 0 && t <= skin)) continue;
        this.distance = t; this.triangle = triangle; this.front = det > 0;
        found = true;
        if (any) return true;
      }
    }
    return found;
  }
}
