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
  /** Written in place by setMeshEmission. */
  readonly emission: Float64Array;
  readonly doubleSided: boolean;
  readonly float32Positions: boolean;
  readonly cacheBox: Float64Array;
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
    const box = this.tree.nodeBox;
    // A conservative round-to-float32 enclosure for cache invalidation. The actual origin test uses the real box.
    this.cacheBox = this.float32Positions ? new Float64Array(6) : box;
    if (this.float32Positions) {
      for (let i = 0; i < 6; i++) {
        const margin = Math.max(2 ** -150, Math.abs(box[i]) * 2 ** -24);
        this.cacheBox[i] = box[i] + (i < 3 ? -margin : margin);
      }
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
  // The float32 enclosure also covers hits exactly at a rounded origin.
  const boxes = mesh.cacheBox;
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
  readonly #localRay = new Float64Array(10);
  readonly #origins: Float64Array;
  readonly #rounded: Float32Array;
  readonly #canRound: Uint8Array;

  constructor(meshCount = 0) {
    this.#origins = new Float64Array(meshCount * 3);
    this.#rounded = new Float32Array(meshCount * 3);
    this.#canRound = new Uint8Array(meshCount);
  }

  /** Cache the local origin for each mesh once before tracing or replaying a probe's rays. */
  preparePrimary(meshes: readonly DiffuseMesh[], ray: Float64Array): void {
    const origins = this.#origins, rounded = this.#rounded;
    for (let index = 0; index < meshes.length; index++) {
      const item = meshes[index], p = item.position, r = item.rotation, o = index * 3;
      const x = ray[0] - p[0], y = ray[1] - p[1], z = ray[2] - p[2];
      origins[o] = item.rotated ? r[0] * x + r[3] * y + r[6] * z : x;
      origins[o + 1] = item.rotated ? r[1] * x + r[4] * y + r[7] * z : y;
      origins[o + 2] = item.rotated ? r[2] * x + r[5] * y + r[8] * z : z;
      if (!item.float32Positions) continue;
      rounded[o] = origins[o]; rounded[o + 1] = origins[o + 1]; rounded[o + 2] = origins[o + 2];
      const rx = rounded[o], ry = rounded[o + 1], rz = rounded[o + 2], box = item.tree.nodeBox;
      this.#canRound[index] = (rx !== origins[o] || ry !== origins[o + 1] || rz !== origins[o + 2])
        && rx >= box[0] && rx <= box[3] && ry >= box[1] && ry <= box[4] && rz >= box[2] && rz <= box[5] ? 1 : 0;
    }
  }
  readonly originOffset = new Float64Array(3);
  rounded = false;
  distance = Infinity;
  triangle = -1;
  mesh = -1;
  front = false;

  /**
   * Trace from reusable storage in the order origin, direction, maximum and minimum distance.
   * A primary ray can start on a front face. A ray leaving that face at zero distance passes it.
   */
  trace(meshes: readonly DiffuseMesh[], ray: Float64Array, any: boolean): boolean {
    const ox = ray[0], oy = ray[1], oz = ray[2], dx = ray[3], dy = ray[4], dz = ray[5], minimum = ray[7];
    this.distance = ray[6];
    this.mesh = -1;
    const primary = !any && this.#origins.length !== 0;
    for (let index = 0; index < meshes.length; index++) {
      const item = meshes[index], p = item.position, r = item.rotation, o = index * 3;
      let localX: number, localY: number, localZ: number;
      let localDx = dx, localDy = dy, localDz = dz;
      if (primary) {
        localX = this.#origins[o]; localY = this.#origins[o + 1]; localZ = this.#origins[o + 2];
      } else {
        const x = ox - p[0], y = oy - p[1], z = oz - p[2];
        localX = item.rotated ? r[0] * x + r[3] * y + r[6] * z : x;
        localY = item.rotated ? r[1] * x + r[4] * y + r[7] * z : y;
        localZ = item.rotated ? r[2] * x + r[5] * y + r[8] * z : z;
      }
      if (item.rotated) {
        localDx = r[0] * dx + r[3] * dy + r[6] * dz;
        localDy = r[1] * dx + r[4] * dy + r[7] * dz;
        localDz = r[2] * dx + r[5] * dy + r[8] * dz;
      }
      const local = this.#localRay;
      const boxes = item.tree.nodeBox;
      const round = primary && minimum === 0 && this.#canRound[index] === 1;
      if (round) {
        local[7] = this.#rounded[o]; local[8] = this.#rounded[o + 1]; local[9] = this.#rounded[o + 2];
      }
      if (!round && !hitsBox(boxes, 0, localX, localY, localZ, localDx, localDy, localDz, minimum, this.distance)) continue;
      local[0] = localX; local[1] = localY; local[2] = localZ;
      local[3] = localDx; local[4] = localDy; local[5] = localDz; local[6] = minimum;
      const hit = this.#visit(item, local, any, round);
      if (hit) {
        if (this.rounded) this.#setOriginOffset(item, local);
        this.mesh = index;
        if (any) return true;
      }
    }
    return this.mesh !== -1;
  }

  #setOriginOffset(mesh: DiffuseMesh, local: Float64Array): void {
    const x = local[7] - local[0], y = local[8] - local[1], z = local[9] - local[2], offset = this.originOffset;
    if (mesh.rotated) {
      const r = mesh.rotation;
      offset[0] = r[0] * x + r[1] * y + r[2] * z;
      offset[1] = r[3] * x + r[4] * y + r[5] * z;
      offset[2] = r[6] * x + r[7] * y + r[8] * z;
    } else {
      offset[0] = x; offset[1] = y; offset[2] = z;
    }
  }

  /**
   * Sets the result to a hit found by trace for this probe and pose. For a regular hit the triangle's distance uses
   * trace's arithmetic in the same order. A rounded origin hit has zero distance and a reconstructed shading offset.
   */
  replay(meshes: readonly DiffuseMesh[], ray: Float64Array, mesh: number, triangle: number, front: boolean, rounded: boolean): void {
    const item = meshes[mesh], r = item.rotation, o = mesh * 3;
    const x = this.#origins[o], y = this.#origins[o + 1], z = this.#origins[o + 2];
    let dx = ray[3], dy = ray[4], dz = ray[5];
    if (item.rotated) {
      const wx = ray[3], wy = ray[4], wz = ray[5];
      dx = r[0] * wx + r[3] * wy + r[6] * wz;
      dy = r[1] * wx + r[4] * wy + r[7] * wz;
      dz = r[2] * wx + r[5] * wy + r[8] * wz;
    }
    this.mesh = mesh; this.triangle = triangle; this.front = front; this.rounded = rounded;
    if (rounded) {
      const local = this.#localRay;
      local[0] = x; local[1] = y; local[2] = z;
      local[7] = this.#rounded[o]; local[8] = this.#rounded[o + 1]; local[9] = this.#rounded[o + 2];
      this.#setOriginOffset(item, local);
      this.distance = 0;
      return;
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
  }

  #visit(mesh: DiffuseMesh, local: Float64Array, any: boolean, round: boolean): boolean {
    const x = local[0], y = local[1], z = local[2], dx = local[3], dy = local[4], dz = local[5], minimum = local[6];
    const { nodeBox, nodeA, nodeB, triOrder } = mesh.tree, { triangles } = mesh, stack = this.#stack;
    const includeOrigin = !any && minimum === 0;
    const rx = local[7], ry = local[8], rz = local[9];
    let size = 1, found = false;
    stack[0] = 0;
    while (size > 0) {
      const node = stack[--size], box = node * 6;
      const roundedInNode = round && rx >= nodeBox[box] && rx <= nodeBox[box + 3] && ry >= nodeBox[box + 1]
        && ry <= nodeBox[box + 4] && rz >= nodeBox[box + 2] && rz <= nodeBox[box + 5];
      if (node !== 0 && !roundedInNode && !hitsBox(nodeBox, box, x, y, z, dx, dy, dz, minimum, this.distance)) continue;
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
        // A Float32 mesh may round a face away from its authored plane. Reconcile only if the
        // locally rounded origin lies on this triangle, without a ray-distance or spacing skin.
        if (roundedInNode) {
          const sx = rx - triangles[offset], sy = ry - triangles[offset + 1], sz = rz - triangles[offset + 2];
          const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
          if (bx * qx + by * qy + bz * qz === 0) {
            const u = (sx * px + sy * py + sz * pz) / det;
            const v = (dx * qx + dy * qy + dz * qz) / det;
            if (u >= 0 && v >= 0 && u + v <= 1) {
              if (det > 0 && this.distance > 0) {
                this.distance = 0; this.triangle = triangle; this.front = true; this.rounded = true;
                found = true;
              }
              continue;
            }
          }
        }
        const sx = x - triangles[offset], sy = y - triangles[offset + 1], sz = z - triangles[offset + 2];
        const u = (sx * px + sy * py + sz * pz) / det;
        if (u < 0 || u > 1) continue;
        const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
        const v = (dx * qx + dy * qy + dz * qz) / det;
        if (v < 0 || u + v > 1) continue;
        const t = (bx * qx + by * qy + bz * qz) / det;
        if (!(t < this.distance) || (t <= minimum && (!includeOrigin || t !== 0 || det < 0))) continue;
        this.distance = t; this.triangle = triangle; this.front = det > 0; this.rounded = false;
        found = true;
        if (any) return true;
      }
    }
    return found;
  }
}
