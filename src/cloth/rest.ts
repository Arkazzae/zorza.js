// The net of a cloth as it was made: points in columns and rows, their distances, the folds they were tailored with, and
// how far each may get from what holds it. Load-time code; solve.ts moves the points.
import { fail } from '../core/assert.ts';
import { checkRing, netFrames } from './surface.ts';

/** The shape of a net: flat, hanging from its top edge, or points of your own. */
export interface ClothShape {
  /** Points across and down, 2 or more each. */
  readonly columns: number;
  readonly rows: number;
  /** Size of a flat sheet, m. It lies in the local XY plane: x from −width/2 to width/2, y from 0 down. */
  readonly width?: number;
  readonly height?: number;
  /** Your own rest points in place of a size: x, y, z for each, row by row. Folds in them stay in the cloth. */
  readonly points?: ArrayLike<number>;
  /** Join the last column to the first. Give points for at least 3 columns, up to 256 points in all. Rings use the fine net. */
  readonly wrap?: boolean;
}

/** The rest points of a shape, checked. */
export function restPoints({ columns, rows, width, height, points, wrap }: ClothShape): Float64Array {
  if (!(Number.isInteger(columns) && Number.isInteger(rows) && columns >= 2 && rows >= 2)) fail(`cloth: columns and rows are integers of 2 or more, got ${columns} × ${rows}`);
  if (wrap !== undefined && typeof wrap !== 'boolean') fail(`cloth: wrap must be true or false, got ${String(wrap)}`);
  if (wrap) {
    checkRing(columns, rows, 'cloth');
    if (!points || width !== undefined || height !== undefined) fail('cloth: wrap needs explicit points without width or height');
  }
  const size = columns * rows * 3;
  if (points) {
    if (points.length !== size) fail(`cloth: points has ${points.length} numbers, expected ${size}`);
    const out = Float64Array.from(points);
    if (!out.every(Number.isFinite)) fail('cloth: a point is not finite');
    return out;
  }
  if (!(width! > 0 && height! > 0 && width! + height! < Infinity)) fail('cloth: give points, or a width and a height above 0');
  const out = new Float64Array(size);
  for (let r = 0, o = 0; r < rows; r++) for (let c = 0; c < columns; c++, o += 3) { out[o] = (c / (columns - 1) - 0.5) * width!; out[o + 1] = -r / (rows - 1) * height!; }
  return out;
}

/** What the solver keeps of the rest shape. Every list has one entry for each point. */
export interface NetRest {
  /** Distance to the point before it in its row, above it in its column, and to the two diagonal ones above. */
  readonly across: Float64Array;
  readonly down: Float64Array;
  readonly left: Float64Array;
  readonly right: Float64Array;
  /** Where on the way between its neighbours a point lies, 0 to 1, and how far it stands off that line along its normal. */
  readonly acrossShare: Float64Array;
  readonly acrossFold: Float64Array;
  readonly downShare: Float64Array;
  readonly downFold: Float64Array;
  /** Mean distances, m, and the area of the cloth, m². */
  readonly spacingAcross: number;
  readonly spacingDown: number;
  readonly area: number;
}

const apart = (p: Float64Array, i: number, j: number): number => {
  const x = p[j * 3] - p[i * 3], y = p[j * 3 + 1] - p[i * 3 + 1], z = p[j * 3 + 2] - p[i * 3 + 2];
  return Math.sqrt(x * x + y * y + z * z);
};

export function measureNet(rest: Float64Array, columns: number, rows: number, crease: number, wrap: boolean): NetRest {
  const count = columns * rows, list = (): Float64Array => new Float64Array(count);
  const net = { across: list(), down: list(), left: list(), right: list(), acrossShare: list(), acrossFold: list(), downShare: list(), downFold: list() };
  const frames = new Float64Array(count * 9);
  netFrames(rest, columns, rows, frames, wrap);
  let sumAcross = 0, sumDown = 0, area = 0;
  /** The fold at `b` between `a` and `c`. */
  function fold(a: number, b: number, c: number, share: Float64Array, height: Float64Array): void {
    const before = apart(rest, a, b), after = apart(rest, b, c), s = before / (before + after);
    let off = 0;
    for (let k = 0; k < 3; k++) off += (rest[a * 3 + k] * (1 - s) + rest[c * 3 + k] * s - rest[b * 3 + k]) * frames[b * 9 + 6 + k];
    share[b] = s;
    height[b] = off * crease;
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      const i = r * columns + c, before = c > 0 ? i - 1 : i + columns - 1, after = c < columns - 1 ? i + 1 : i - columns + 1;
      if (c > 0 || wrap) sumAcross += net.across[i] = apart(rest, i, before);
      if (r > 0) sumDown += net.down[i] = apart(rest, i, i - columns);
      if (r > 0 && (c > 0 || wrap)) { net.left[i] = apart(rest, i, before - columns); area += net.across[i] * net.down[i]; }
      if (r > 0 && (c < columns - 1 || wrap)) net.right[i] = apart(rest, i, after - columns);
      if (wrap || (c > 0 && c < columns - 1)) fold(before, i, after, net.acrossShare, net.acrossFold);
      if (r > 0 && r < rows - 1) fold(i - columns, i, i + columns, net.downShare, net.downFold);
    }
  }
  for (let i = 0; i < count; i++) if (((wrap || i % columns > 0) && !(net.across[i] > 1e-6)) || (i >= columns && !(net.down[i] > 1e-6))) fail(`cloth: point ${i} lies on its neighbour`);
  return { ...net, spacingAcross: sumAcross / ((wrap ? columns : columns - 1) * rows), spacingDown: sumDown / (columns * (rows - 1)), area };
}

/**
 * For every point the nearest held one along the net, and how far it is: a hanging cloth cannot get further away than it
 * is long, however few steps the solver takes (Kim, Chentanez, Müller, "Long range attachments", 2012). −1 without one.
 */
export function findHolds(held: Uint8Array, { across, down }: NetRest, columns: number, rows: number, hold: Int32Array, reach: Float64Array, wrap: boolean): void {
  for (let i = 0; i < held.length; i++) { hold[i] = held[i] ? i : -1; reach[i] = held[i] ? 0 : Infinity; }
  // Forwards and backwards until nothing changes: two rounds for a held edge, a few more for scattered points.
  for (let changed = true; changed;) {
    changed = false;
    if (wrap) for (let first = 0; first < held.length; first += columns) {
      const last = first + columns - 1;
      if (relax(hold, reach, first, last, across[first]) || relax(hold, reach, last, first, across[first])) changed = true;
    }
    for (let i = 0; i < held.length; i++) {
      if (i % columns > 0 && relax(hold, reach, i, i - 1, across[i])) changed = true;
      if (i >= columns && relax(hold, reach, i, i - columns, down[i])) changed = true;
    }
    for (let i = held.length - 1; i >= 0; i--) {
      if (i % columns < columns - 1 && relax(hold, reach, i, i + 1, across[i + 1])) changed = true;
      if (i < columns * (rows - 1) && relax(hold, reach, i, i + columns, down[i + columns])) changed = true;
    }
  }
}

function relax(hold: Int32Array, reach: Float64Array, i: number, j: number, way: number): boolean {
  if (!(reach[j] + way < reach[i] - 1e-9)) return false;
  reach[i] = reach[j] + way;
  hold[i] = hold[j];
  return true;
}
