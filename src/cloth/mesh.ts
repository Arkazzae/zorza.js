// Meshes that hang in a net. A vertex is bound to the cell of the rest net it lies closest to, with the bilinear
// weights of its foot point there; its offset from the net stays in the mesh and turns with the net (draw.ts).

import { buildMesh, type MeshInput } from '../asset/mesh-builder.ts';
import { fail } from '../core/assert.ts';
import type { MeshDesc, NamedMesh } from '../scene-contract/content-types.ts';
import { netFrames, netRadius, restPoints, type ClothShape } from './net.ts';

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

/** A mesh of your own to hang in a net: what `buildMesh` takes, placed in the net's local space. */
export type ClothMeshInput = Omit<MeshInput, 'joints' | 'weights' | 'material' | 'stretch' | 'ranges' | 'mutable' | 'submeshes'> & { readonly material?: number | string };

/** Where on the net the point closest to (x, y, z) is: cell column and row, the fractions in it and the distance. */
function footPoint(net: Float64Array, columns: number, rows: number, wrap: boolean, x: number, y: number, z: number, out: Float64Array): void {
  let best = Infinity;
  const across = wrap ? columns : columns - 1;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < across; c++) {
      const i = (r * columns + c) * 3, j = (r * columns + (c + 1) % columns) * 3;
      const k = i + columns * 3, l = j + columns * 3;
      // Gauss-Newton on the bilinear patch, clamped to the cell; flat rectangles converge in one round.
      let u = 0.5, v = 0.5, dx = 0, dy = 0, dz = 0;
      for (let round = 0; ; round++) {
        const a = (1 - u) * (1 - v), b = u * (1 - v), d = (1 - u) * v, e = u * v;
        dx = x - (a * net[i] + b * net[j] + d * net[k] + e * net[l]);
        dy = y - (a * net[i + 1] + b * net[j + 1] + d * net[k + 1] + e * net[l + 1]);
        dz = z - (a * net[i + 2] + b * net[j + 2] + d * net[k + 2] + e * net[l + 2]);
        if (round === 8) break;
        const ux = (net[j] - net[i]) * (1 - v) + (net[l] - net[k]) * v;
        const uy = (net[j + 1] - net[i + 1]) * (1 - v) + (net[l + 1] - net[k + 1]) * v;
        const uz = (net[j + 2] - net[i + 2]) * (1 - v) + (net[l + 2] - net[k + 2]) * v;
        const vx = (net[k] - net[i]) * (1 - u) + (net[l] - net[j]) * u;
        const vy = (net[k + 1] - net[i + 1]) * (1 - u) + (net[l + 1] - net[j + 1]) * u;
        const vz = (net[k + 2] - net[i + 2]) * (1 - u) + (net[l + 2] - net[j + 2]) * u;
        const uu = ux * ux + uy * uy + uz * uz, vv = vx * vx + vy * vy + vz * vz, uv = ux * vx + uy * vy + uz * vz;
        const det = uu * vv - uv * uv;
        if (!(det > 1e-18)) break;
        const p = dx * ux + dy * uy + dz * uz, q = dx * vx + dy * vy + dz * vz;
        u = Math.min(1, Math.max(0, u + (p * vv - q * uv) / det));
        v = Math.min(1, Math.max(0, v + (q * uu - p * uv) / det));
      }
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < best - 1e-12) { best = d2; out[0] = c; out[1] = r; out[2] = u; out[3] = v; }
    }
  }
  out[4] = Math.sqrt(best);
}

/** The joints and weights of one vertex at fractions u, v of cell c, r. */
function bind(joints: Uint8Array, weights: Float64Array, o: number, columns: number, c: number, r: number, u: number, v: number): void {
  const i = r * columns + c, j = r * columns + (c + 1) % columns;
  joints[o] = i; joints[o + 1] = j; joints[o + 2] = i + columns; joints[o + 3] = j + columns;
  weights[o] = (1 - u) * (1 - v); weights[o + 1] = u * (1 - v); weights[o + 2] = (1 - u) * v; weights[o + 3] = u * v;
}

/** The skinned mesh, with the bounds draw.ts counts on: the net's radius and how far the mesh stands off the net. */
function skinned(input: ClothMeshInput, net: Float64Array, shape: ClothShape, joints: Uint8Array, weights: Float64Array, offset: number): MeshDesc | NamedMesh {
  const { material, ...streams } = input;
  const mesh = buildMesh({ ...streams, joints, weights, material: typeof material === 'number' ? material : 0 });
  const radius = netRadius(net, shape.columns, shape.rows, shape.wrap === true).radius + offset;
  // A box whose half diagonal is the radius: the engine culls with the sphere around it.
  const half = radius / Math.sqrt(3);
  const out = { ...mesh, boundsMin: [-half, -half, -half], boundsMax: [half, half, half] };
  return typeof material === 'string' ? { ...out, material } : out;
}

/**
 * Hangs a mesh of your own in a net of `shape`: a coat finer than its net, a banner with a rod. Each vertex follows
 * the cell of the rest net it is closest to and keeps its offset from it. Put the result in `meshes`.
 */
export function clothSkin(shape: ClothShape, input: ClothMeshInput & { material: string }): NamedMesh;
export function clothSkin(shape: ClothShape, input: ClothMeshInput): MeshDesc;
export function clothSkin(shape: ClothShape, input: ClothMeshInput): MeshDesc | NamedMesh {
  const what = `clothSkin: '${String(input.name)}'`;
  const net = restPoints(shape, what), columns = shape.columns, rows = shape.rows, wrap = shape.wrap === true;
  const positions = input.positions;
  if (positions === undefined || positions.length === 0 || positions.length % 3 !== 0) fail(`${what} needs positions, 3 numbers a vertex`);
  const n = positions.length / 3, joints = new Uint8Array(n * 4), weights = new Float64Array(n * 4), at = new Float64Array(5);
  let offset = 0;
  for (let i = 0; i < n; i++) {
    footPoint(net, columns, rows, wrap, positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2], at);
    if (!(at[4] < Infinity)) fail(`${what}: vertex ${i} is not finite`);
    offset = Math.max(offset, at[4]);
    bind(joints, weights, i * 4, columns, at[0], at[1], at[2], at[3]);
  }
  return skinned(input, net, shape, joints, weights, offset);
}

/**
 * The plain mesh of a cloth: a grid `subdivide` times as fine as the net, its texture running once across (u from the
 * first column) and down (v from the first row). Cloths of one shape share it. Give its material `doubleSided`.
 */
export function clothMesh(shape: ClothShape, grid: ClothGrid & { material: string }): NamedMesh;
export function clothMesh(shape: ClothShape, grid: ClothGrid): MeshDesc;
export function clothMesh(shape: ClothShape, grid: ClothGrid): MeshDesc | NamedMesh {
  const what = `clothMesh: '${String(grid.name)}'`;
  const net = restPoints(shape, what), columns = shape.columns, rows = shape.rows, wrap = shape.wrap === true;
  const sub = grid.subdivide ?? 3;
  if (!(Number.isInteger(sub) && sub >= 1 && sub <= 16)) fail(`${what}: subdivide is an integer from 1 to 16, got ${String(sub)}`);
  const cells = wrap ? columns : columns - 1, across = cells * sub, down = (rows - 1) * sub, n = (across + 1) * (down + 1);
  if (n > 0xffff) fail(`${what}: ${n} vertices; use a smaller subdivide`);
  const positions = new Float64Array(n * 3), normals = new Float64Array(n * 3), uvs = new Float64Array(n * 2);
  const joints = new Uint8Array(n * 4), weights = new Float64Array(n * 4), frames = new Float64Array(columns * rows * 9);
  netFrames(net, columns, rows, wrap, frames);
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
  return skinned({ name: grid.name, positions, normals, uvs, indices, material: grid.material }, net, shape, joints, weights, 0);
}
