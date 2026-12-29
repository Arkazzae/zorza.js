// The net of a cloth as it was made: points in columns and rows, the constraints between them and the check of the
// definition. Load-time code; the step is in world.ts.

import { fail } from '../core/assert.ts';

/** Largest net: a vertex names its net points with 8-bit joint indices. */
export const MAX_CLOTH_POINTS = 256;

/** The shape of a net: flat, hanging from its top edge, or points of your own. */
export interface ClothShape {
  /** Points across, 2 or more (3 or more when `wrap` is set). */
  readonly columns: number;
  /** Points down, 2 or more. `columns × rows` is at most 256. */
  readonly rows: number;
  /** Width of the flat sheet, m. Give it with `height`, or give `points`. */
  readonly width?: number;
  /** Height of the flat sheet, m. The sheet lies in the local XY plane: x from −width/2 to width/2, y from 0 down. */
  readonly height?: number;
  /** Your own rest points: x, y, z for each, row by row, `columns × rows × 3` numbers in the cloth's local space. */
  readonly points?: ArrayLike<number>;
  /** The last column joins the first: a tube, such as a skirt or a sleeve. @default false */
  readonly wrap?: boolean;
}

/** Constraints of a net: pairs of points, their rest lengths and which compliance each takes. */
export interface Links {
  readonly a: Uint16Array;
  readonly b: Uint16Array;
  readonly rest: Float64Array;
  readonly kind: Uint8Array;
}

export const LINK_STRETCH = 0, LINK_SHEAR = 1, LINK_BEND = 2;

function count(value: unknown, what: string, least: number): number {
  if (!(Number.isInteger(value) && (value as number) >= least)) fail(`${what}: an integer of ${least} or more, got ${String(value)}`);
  return value as number;
}

/** The rest points of a shape, checked. */
export function restPoints(shape: ClothShape, what: string): Float64Array {
  const wrap = shape.wrap === true;
  const columns = count(shape.columns, `${what}: columns`, wrap ? 3 : 2), rows = count(shape.rows, `${what}: rows`, 2);
  const n = columns * rows;
  if (n > MAX_CLOTH_POINTS) fail(`${what}: ${columns} × ${rows} is ${n} points; a net holds at most ${MAX_CLOTH_POINTS}`);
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
 * Edges, the two diagonals of each cell, and links across two cells, which resist bending. The order is fixed: the
 * solver is a Gauss-Seidel sweep, and its result depends on it.
 */
export function netLinks(rest: Float64Array, columns: number, rows: number, wrap: boolean, what: string): Links {
  const a: number[] = [], b: number[] = [], len: number[] = [], kind: number[] = [];
  const link = (i: number, j: number, k: number): void => {
    const dx = rest[j * 3] - rest[i * 3], dy = rest[j * 3 + 1] - rest[i * 3 + 1], dz = rest[j * 3 + 2] - rest[i * 3 + 2];
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (k === LINK_STRETCH && !(d > 1e-6)) fail(`${what}: points ${i} and ${j} are neighbours at the same place`);
    a.push(i); b.push(j); len.push(d); kind.push(k);
  };
  const at = (c: number, r: number): number => r * columns + c % columns;
  const across = wrap ? columns : columns - 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      if (c < across) link(at(c, r), at(c + 1, r), LINK_STRETCH);
      if (r < rows - 1) link(at(c, r), at(c, r + 1), LINK_STRETCH);
    }
  }
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < across; c++) {
      link(at(c, r), at(c + 1, r + 1), LINK_SHEAR);
      link(at(c + 1, r), at(c, r + 1), LINK_SHEAR);
    }
  }
  // In a tube of 3 or 4 columns a link across two would repeat an edge or a link already made.
  const twoAcross = wrap ? (columns > 4 ? columns : columns === 4 ? 2 : 0) : columns - 2;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      if (c < twoAcross) link(at(c, r), at(c + 2, r), LINK_BEND);
      if (r < rows - 2) link(at(c, r), at(c, r + 2), LINK_BEND);
    }
  }
  return { a: Uint16Array.from(a), b: Uint16Array.from(b), rest: Float64Array.from(len), kind: Uint8Array.from(kind) };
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
