// Static heightfields: a regular grid of heights in the shape's XZ plane,
// +Y up. Sample (i, k) sits at x = i·cellX, z = k·cellZ (local origin at the
// grid corner); each cell is two triangles. Triangles are generated on
// demand, so a large terrain costs memory only for its heights.

import { fail } from '../core/assert.ts';
import { Shape, SHAPE_HEIGHTFIELD } from './shapes.ts';

export interface HeightfieldData {
  /** Samples along X (columns) and Z (rows). */
  cols: number;
  rows: number;
  /** heights[k·cols + i]. */
  heights: Float64Array;
  cellX: number;
  cellZ: number;
  minHeight: number;
  maxHeight: number;
}

/**
 * @internal A heightfield shape without its collision code: the water volumes' surface data. Games make the shape with
 * heightfield() from mesh-builder.ts.
 */
export function heightfieldShape(cols: number, rows: number, heights: ArrayLike<number>, cellX: number, cellZ: number): Shape {
  if (cols < 2 || rows < 2) fail('physics: a heightfield needs at least 2×2 samples');
  if (heights.length < cols * rows) fail(`physics: heightfield needs ${cols * rows} heights`);
  if (!(cellX > 0) || !(cellZ > 0)) fail('physics: heightfield cell size must be positive');
  const H = Float64Array.from({ length: cols * rows }, (_, i) => heights[i]);
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < H.length; i++) { if (!Number.isFinite(H[i])) fail('physics: heightfield heights must be finite'); lo = Math.min(lo, H[i]); hi = Math.max(hi, H[i]); }
  const data: HeightfieldData = { cols, rows, heights: H, cellX, cellZ, minHeight: lo, maxHeight: hi };
  const s = new Shape(SHAPE_HEIGHTFIELD);
  s.heightfield = data;
  const b = s.localAabb;
  b[0] = 0; b[1] = lo; b[2] = 0; b[3] = (cols - 1) * cellX; b[4] = hi; b[5] = (rows - 1) * cellZ;
  s.boundingRadius = Math.sqrt(b[3] * b[3] + b[5] * b[5] + Math.max(lo * lo, hi * hi));
  return s;
}

/**
 * Writes triangle t of the heightfield (t = 2·(k·(cols−1) + i) + half) as
 * 9 local coordinates into out[o..]; counter-clockwise seen from above.
 */
export function heightfieldTriangle(h: HeightfieldData, t: number, out: Float64Array, o: number): void {
  const half = t & 1, cell = t >> 1;
  const cw = h.cols - 1;
  const k = Math.floor(cell / cw), i = cell - k * cw;
  const x0 = i * h.cellX, x1 = x0 + h.cellX, z0 = k * h.cellZ, z1 = z0 + h.cellZ;
  const H = h.heights, c = h.cols;
  const y00 = H[k * c + i], y10 = H[k * c + i + 1], y01 = H[(k + 1) * c + i], y11 = H[(k + 1) * c + i + 1];
  // Split along the (i, k)–(i+1, k+1) diagonal. Seen from +Y, counter-clockwise is x→−z.
  if (half === 0) {
    out[o] = x0; out[o + 1] = y00; out[o + 2] = z0;
    out[o + 3] = x0; out[o + 4] = y01; out[o + 5] = z1;
    out[o + 6] = x1; out[o + 7] = y11; out[o + 8] = z1;
  } else {
    out[o] = x0; out[o + 1] = y00; out[o + 2] = z0;
    out[o + 3] = x1; out[o + 4] = y11; out[o + 5] = z1;
    out[o + 6] = x1; out[o + 7] = y10; out[o + 8] = z0;
  }
}

/**
 * Triangles of cells overlapping the local box (min x, y, z, max x, y, z: [x0, x1] × [z0, z1] and heights), into
 * out; returns the count. The box comes in an array: six computed doubles passed to the call would each be boxed.
 */
export function heightfieldQuery(h: HeightfieldData, box: Float64Array, out: Int32Array): number {
  const x0 = box[0], y0 = box[1], z0 = box[2], x1 = box[3], y1 = box[4], z1 = box[5];
  if (y0 > h.maxHeight || y1 < h.minHeight) return 0;
  const cw = h.cols - 1, rw = h.rows - 1;
  let i0 = Math.floor(x0 / h.cellX), i1 = Math.floor(x1 / h.cellX);
  let k0 = Math.floor(z0 / h.cellZ), k1 = Math.floor(z1 / h.cellZ);
  if (i0 < 0) i0 = 0; if (k0 < 0) k0 = 0;
  if (i1 > cw - 1) i1 = cw - 1; if (k1 > rw - 1) k1 = rw - 1;
  let n = 0;
  const H = h.heights, c = h.cols;
  for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) {
    // Skip cells entirely above or below the box.
    const a = H[k * c + i], b = H[k * c + i + 1], d = H[(k + 1) * c + i], e = H[(k + 1) * c + i + 1];
    const lo = Math.min(a, b, d, e), hi = Math.max(a, b, d, e);
    if (lo > y1 || hi < y0) continue;
    if (n + 2 > out.length) return n;
    const cell = k * cw + i;
    out[n++] = 2 * cell; out[n++] = 2 * cell + 1;
  }
  return n;
}
