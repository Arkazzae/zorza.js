// Mesh vertices in the undeformed grid, before choosing a skin or splitting it into patches.
import { fail } from '../core/assert.ts';

/** A grid drawn over a net, finer than the net. */
export interface ClothGrid {
  readonly name: string;
  /** Mesh cells along each side of a net cell, 1 to 16. @default 3 */
  readonly subdivide?: number;
  /** A material index, or a material's name. @default 0 */
  readonly material?: number | string;
  /** Times the texture repeats across and down. @default [1, 1] */
  readonly uvRepeat?: readonly [number, number];
}

/** The joints and weights of one vertex at fractions u, v of cell c, r. */
export function bind(joints: Uint8Array | Uint32Array, weights: Float64Array, o: number, columns: number, c: number, r: number, u: number, v: number): void {
  const i = r * columns + c, j = r * columns + (c + 1) % columns;
  joints[o] = i; joints[o + 1] = j; joints[o + 2] = i + columns; joints[o + 3] = j + columns;
  weights[o] = (1 - u) * (1 - v); weights[o + 1] = u * (1 - v); weights[o + 2] = (1 - u) * v; weights[o + 3] = u * v;
}

export function gridStreams(net: Float64Array, frames: Float64Array, columns: number, rows: number, wrap: boolean, grid: ClothGrid, what: string) {
  const sub = grid.subdivide ?? 3;
  if (!(Number.isInteger(sub) && sub >= 1 && sub <= 16)) fail(`${what}: subdivide is an integer from 1 to 16, got ${String(sub)}`);
  const cells = wrap ? columns : columns - 1, across = cells * sub, down = (rows - 1) * sub, n = (across + 1) * (down + 1);
  if (n > 0xffff) fail(`${what}: ${n} vertices; use a smaller subdivide`);
  const positions = new Float64Array(n * 3), normals = new Float64Array(n * 3), uvs = new Float64Array(n * 2);
  const joints = columns * rows <= 256 ? new Uint8Array(n * 4) : new Uint32Array(n * 4), weights = new Float64Array(n * 4);
  const repeat = grid.uvRepeat ?? [1, 1];
  for (let y = 0; y <= down; y++) {
    const r = Math.min(rows - 2, (y / sub) | 0), v = y / sub - r;
    for (let x = 0; x <= across; x++) {
      const i = y * (across + 1) + x;
      const c = Math.min(cells - 1, (x / sub) | 0), u = x / sub - c;
      bind(joints, weights, i * 4, columns, c, r, u, v);
      let nx = 0, ny = 0, nz = 0;
      for (let k = 0; k < 4; k++) {
        const p = joints[i * 4 + k], w = weights[i * 4 + k];
        for (let axis = 0; axis < 3; axis++) positions[i * 3 + axis] += w * net[p * 3 + axis];
        // The front faces +Z on a flat sheet: the frame's third axis (across × down) points the other way.
        nx -= w * frames[p * 9 + 6]; ny -= w * frames[p * 9 + 7]; nz -= w * frames[p * 9 + 8];
      }
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      normals[i * 3] = nx / l; normals[i * 3 + 1] = ny / l; normals[i * 3 + 2] = nz / l;
      uvs[i * 2] = x / across * repeat[0]; uvs[i * 2 + 1] = y / down * repeat[1];
    }
  }
  const indices: number[] = [];
  for (let y = 0; y < down; y++) {
    for (let x = 0; x < across; x++) {
      const a = y * (across + 1) + x, b = a + across + 1;
      indices.push(a, b, b + 1, a, b + 1, a + 1);
    }
  }
  return { positions, normals, uvs, indices, joints, weights };
}
