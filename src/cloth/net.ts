// Single-mesh skinning uses one byte per joint index. Larger nets use patches.ts.

import { fail } from '../core/assert.ts';
import type { ClothShape } from './rest.ts';

/** Maximum number of points for one mesh built by clothMesh or clothSkin. */
export const MAX_CLOTH_POINTS = 256;

function count(value: unknown, what: string, least: number): number {
  if (!(Number.isInteger(value) && (value as number) >= least)) fail(`${what}: an integer of ${least} or more, got ${String(value)}`);
  return value as number;
}

/** The rest points of a shape, checked. */
export function restPoints(shape: ClothShape, what: string): Float64Array {
  const wrap = shape.wrap === true;
  const columns = count(shape.columns, `${what}: columns`, wrap ? 3 : 2), rows = count(shape.rows, `${what}: rows`, 2);
  const n = columns * rows;
  if (n > MAX_CLOTH_POINTS) fail(`${what}: ${columns} × ${rows} is ${n} points; a single mesh holds at most ${MAX_CLOTH_POINTS}`);
  const out = new Float64Array(n * 3);
  if (shape.points !== undefined) {
    if (shape.width !== undefined || shape.height !== undefined) fail(`${what}: give points, or width and height, not both`);
    if (shape.points.length !== n * 3) fail(`${what}: points has ${shape.points.length} numbers, expected ${n * 3}`);
    for (let i = 0; i < n * 3; i++) {
      if (!Number.isFinite(shape.points[i])) fail(`${what}: points[${i}] is not finite`);
      out[i] = shape.points[i];
    }
    return out;
  }
  const w = shape.width, h = shape.height;
  if (!(w !== undefined && w > 0 && w < Infinity && h !== undefined && h > 0 && h < Infinity)) {
    fail(`${what}: give width and height above 0, or points`);
  }
  if (wrap) fail(`${what}: wrap needs points; a flat sheet has two free sides`);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      const i = (r * columns + c) * 3;
      out[i] = (c / (columns - 1) - 0.5) * w;
      out[i + 1] = -(r / (rows - 1)) * h;
    }
  }
  return out;
}

/**
 * The frame of every point from its neighbours: 9 numbers, the unit axes across, down and out of the surface. A
 * point whose neighbours give no frame (the net folded onto a line) keeps the one `out` already holds.
 */
export function netFrames(points: Float64Array, columns: number, rows: number, wrap: boolean, out: Float64Array): void {
  for (let r = 0; r < rows; r++) {
    const row = r * columns, up = (r > 0 ? r - 1 : r) * columns, down = (r < rows - 1 ? r + 1 : r) * columns;
    for (let c = 0; c < columns; c++) {
      const left = wrap ? (c + columns - 1) % columns : c > 0 ? c - 1 : c;
      const right = wrap ? (c + 1) % columns : c < columns - 1 ? c + 1 : c;
      const l = (row + left) * 3, h = (row + right) * 3, t = (up + c) * 3, u = (down + c) * 3;
      let ax = points[h] - points[l], ay = points[h + 1] - points[l + 1], az = points[h + 2] - points[l + 2];
      const bx = points[u] - points[t], by = points[u + 1] - points[t + 1], bz = points[u + 2] - points[t + 2];
      const al = Math.sqrt(ax * ax + ay * ay + az * az);
      if (!(al > 1e-9)) continue;
      ax /= al; ay /= al; az /= al;
      let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (!(nl > 1e-9)) continue;
      nx /= nl; ny /= nl; nz /= nl;
      const o = (row + c) * 9;
      out[o] = ax; out[o + 1] = ay; out[o + 2] = az;
      out[o + 3] = ny * az - nz * ay; out[o + 4] = nz * ax - nx * az; out[o + 5] = nx * ay - ny * ax;
      out[o + 6] = nx; out[o + 7] = ny; out[o + 8] = nz;
    }
  }
}

/**
 * The radius that holds a net of this rest shape while its cloth keeps its size, around the centre of its points:
 * the furthest rest point, a sixth more for stretch, and a cell's diagonal, which a vertex can stand off its points.
 * The mesh's bounds are this plus the mesh's offset from the net; draw.ts scales them up when the net goes further.
 */
export function netRadius(rest: Float64Array, columns: number, rows: number, wrap: boolean): { radius: number; cell: number } {
  const n = columns * rows;
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n * 3; i += 3) { cx += rest[i]; cy += rest[i + 1]; cz += rest[i + 2]; }
  cx /= n; cy /= n; cz /= n;
  let far = 0, cell = 0;
  for (let i = 0; i < n * 3; i += 3) {
    const x = rest[i] - cx, y = rest[i + 1] - cy, z = rest[i + 2] - cz;
    far = Math.max(far, x * x + y * y + z * z);
  }
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < (wrap ? columns : columns - 1); c++) {
      const i = (r * columns + c) * 3, j = ((r + 1) * columns + (c + 1) % columns) * 3;
      const x = rest[j] - rest[i], y = rest[j + 1] - rest[i + 1], z = rest[j + 2] - rest[i + 2];
      cell = Math.max(cell, x * x + y * y + z * z);
    }
  }
  cell = Math.sqrt(cell);
  return { radius: Math.sqrt(far) * 7 / 6 + cell, cell };
}
