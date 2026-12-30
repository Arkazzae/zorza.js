// Meshes that hang in a net. A vertex is bound to the cell of the rest net it lies closest to, with the bilinear
// weights of its foot point there; its offset from the net stays in the mesh and turns with the net (draw.ts).

import { buildMesh, type MeshInput } from '../asset/mesh-builder.ts';
import { fail } from '../core/assert.ts';
import type { MeshDesc, NamedMesh } from '../scene-contract/content-types.ts';
import { netFrames, netRadius, restPoints } from './net.ts';
import type { ClothShape } from './rest.ts';
import { bind, gridStreams, type ClothGrid } from './grid.ts';
export type { ClothGrid } from './grid.ts';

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

/** The skinned mesh, with the bounds draw.ts counts on: the net's radius and how far the mesh stands off the net. */
function skinned(input: ClothMeshInput, net: Float64Array, shape: ClothShape, joints: Uint8Array | Uint32Array, weights: Float64Array, offset: number): MeshDesc | NamedMesh {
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
  const frames = new Float64Array(columns * rows * 9);
  netFrames(net, columns, rows, wrap, frames);
  const { positions, normals, uvs, indices, joints, weights } = gridStreams(net, frames, columns, rows, wrap, grid, what);
  return skinned({ name: grid.name, positions, normals, uvs, indices, material: grid.material }, net, shape, joints, weights, 0);
}
