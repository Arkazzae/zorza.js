import { fail } from '../core/assert.ts';
import { buildTriangleBvh, type TriangleBvh } from '../core/triangle-bvh.ts';
import type { DiffuseGiMesh, DiffuseGiVec3 } from './types.ts';

const ZERO: DiffuseGiVec3 = [0, 0, 0];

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
  position: DiffuseGiVec3 = ZERO;
  readonly rotation = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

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

  setTransform(position: ArrayLike<number>, rotation?: ArrayLike<number>): void {
    const next = vector(position, 'mesh position');
    if (rotation !== undefined) {
      if (rotation.length !== 4) fail('GI mesh rotation must contain four quaternion components');
      let x = rotation[0], y = rotation[1], z = rotation[2], w = rotation[3];
      const length = Math.hypot(x, y, z, w);
      if (length === 0 || !Number.isFinite(length)) fail('GI mesh rotation must be a nonzero finite quaternion');
      x /= length; y /= length; z /= length; w /= length;
      const r = this.rotation;
      r[0] = 1 - 2 * (y * y + z * z); r[1] = 2 * (x * y - z * w); r[2] = 2 * (x * z + y * w);
      r[3] = 2 * (x * y + z * w); r[4] = 1 - 2 * (x * x + z * z); r[5] = 2 * (y * z - x * w);
      r[6] = 2 * (x * z - y * w); r[7] = 2 * (y * z + x * w); r[8] = 1 - 2 * (x * x + y * y);
    }
    this.position = next;
  }
}

/** Reusable closest-hit traversal. Rigid transforms preserve the distance along the ray. */
export class DiffuseRayQuery {
  readonly #stack = new Int32Array(64);
  readonly #origin = new Float64Array(3);
  readonly #direction = new Float64Array(3);
  distance = Infinity;
  triangle = -1;
  mesh = -1;
  front = false;

  trace(meshes: readonly DiffuseMesh[], ox: number, oy: number, oz: number, dx: number, dy: number, dz: number,
    maximum: number, minimum: number, any: boolean): boolean {
    this.distance = maximum;
    this.mesh = -1;
    const origin = this.#origin, direction = this.#direction;
    for (let index = 0; index < meshes.length; index++) {
      const item = meshes[index], p = item.position, r = item.rotation;
      const x = ox - p[0], y = oy - p[1], z = oz - p[2];
      for (let axis = 0; axis < 3; axis++) {
        origin[axis] = r[axis] * x + r[axis + 3] * y + r[axis + 6] * z;
        direction[axis] = r[axis] * dx + r[axis + 3] * dy + r[axis + 6] * dz;
      }
      if (this.#visit(item, origin, direction, minimum, any)) {
        this.mesh = index;
        if (any) return true;
      }
    }
    return this.mesh !== -1;
  }

  #visit(mesh: DiffuseMesh, origin: Float64Array, direction: Float64Array, minimum: number, any: boolean): boolean {
    const { nodeBox, nodeA, nodeB, triOrder } = mesh.tree, { triangles } = mesh, stack = this.#stack;
    let size = 1, found = false;
    stack[0] = 0;
    while (size > 0) {
      const node = stack[--size], box = node * 6;
      let start = minimum, end = this.distance;
      for (let axis = 0; axis < 3 && start <= end; axis++) {
        const d = direction[axis], o = origin[axis], lo = nodeBox[box + axis], hi = nodeBox[box + axis + 3];
        if (d === 0) {
          if (o < lo || o > hi) end = -Infinity;
        } else {
          const a = (lo - o) / d, b = (hi - o) / d;
          start = Math.max(start, Math.min(a, b)); end = Math.min(end, Math.max(a, b));
        }
      }
      if (start > end) continue;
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
        const px = direction[1] * bz - direction[2] * by;
        const py = direction[2] * bx - direction[0] * bz;
        const pz = direction[0] * by - direction[1] * bx;
        const det = ax * px + ay * py + az * pz;
        if (det === 0) continue;
        const sx = origin[0] - triangles[offset], sy = origin[1] - triangles[offset + 1], sz = origin[2] - triangles[offset + 2];
        const u = (sx * px + sy * py + sz * pz) / det;
        if (u < 0 || u > 1) continue;
        const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
        const v = (direction[0] * qx + direction[1] * qy + direction[2] * qz) / det;
        if (v < 0 || u + v > 1) continue;
        const t = (bx * qx + by * qy + bz * qz) / det;
        if (!(t > minimum && t < this.distance)) continue;
        this.distance = t; this.triangle = triangle; this.front = det > 0;
        found = true;
        if (any) return true;
      }
    }
    return found;
  }
}
