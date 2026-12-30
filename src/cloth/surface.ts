// The smooth surface through the points of a net, on which a finer net or a mesh hangs.
//
// A place between points follows the four around it. Each says where the place is as seen from it: along the two threads
// and out of the cloth. If every point took its whole way along the threads, the surface would bulge out between the
// points by as much as straight lines fall short, and both have an edge at every thread. Half of the way is the middle of
// the two: the edges cancel out, and the surface bends evenly through the points (a Catmull-Rom surface in all but the
// small terms, 1974). That costs nothing in a frame, for the half goes into numbers that are worked out once.

import { fail } from '../core/assert.ts';

/** A vertex names its joints in one byte. A ring needs both ends of a row in the same patch. */
export const mostJoints = 256;

export function checkRing(columns: number, rows: number, where: string): void {
  if (columns < 3) fail(`${where}: wrap needs at least 3 columns, got ${columns}`);
  if (columns * rows > mostJoints) fail(`${where}: wrap needs a single patch of at most ${mostJoints} points, got ${columns * rows}`);
}

/**
 * The frame of every point from its neighbours: 9 numbers, the ways across and down from one neighbour to the other, and
 * the unit normal. A point whose neighbours lie on a line keeps the normal that `out` holds.
 */
export function netFrames(p: Float64Array, columns: number, rows: number, out: Float64Array, wrap = false): void {
  const seam = wrap ? (columns - 1) * 3 : 0;
  for (let r = 0, w = 0; r < rows; r++) {
    const up = r > 0 ? columns * 3 : 0, under = r < rows - 1 ? columns * 3 : 0;
    for (let c = 0; c < columns; c++, w += 9) {
      const o = w / 3, l = c > 0 ? o - 3 : o + seam, h = c < columns - 1 ? o + 3 : o - seam, t = o - up, u = o + under;
      const ax = p[h] - p[l], ay = p[h + 1] - p[l + 1], az = p[h + 2] - p[l + 2], bx = p[u] - p[t], by = p[u + 1] - p[t + 1], bz = p[u + 2] - p[t + 2];
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx, nn = nx * nx + ny * ny + nz * nz;
      out[w] = ax; out[w + 1] = ay; out[w + 2] = az; out[w + 3] = bx; out[w + 4] = by; out[w + 5] = bz;
      if (!(nn > 1e-20)) continue;
      const n = 1 / Math.sqrt(nn);
      out[w + 6] = nx * n; out[w + 7] = ny * n; out[w + 8] = nz * n;
    }
  }
}

/** A net as it was made, for what hangs on it. */
export class Surface {
  readonly columns: number;
  readonly rows: number;
  readonly wrap: boolean;
  readonly points: Float64Array;
  readonly frames: Float64Array;
  /** Three rows for each point: they take a way from the point to half its share along each thread, and to its height. */
  readonly shares: Float64Array;

  constructor(points: Float64Array, columns: number, rows: number, where = 'cloth', wrap = false) {
    if (!(Number.isSafeInteger(columns) && columns >= 2 && Number.isSafeInteger(rows) && rows >= 2)) {
      fail(`${where}: columns and rows must be integers of at least 2, got ${columns} × ${rows}`);
    }
    if (wrap) checkRing(columns, rows, where);
    this.wrap = wrap;
    if (!(points instanceof Float64Array) || points.length !== columns * rows * 3) {
      fail(`${where}: points has ${points?.length} numbers, expected a Float64Array of ${columns * rows * 3}`);
    }
    for (let i = 0; i < points.length; i++) {
      if (!Number.isFinite(points[i])) fail(`${where}: points[${i}] is ${points[i]}, expected a finite coordinate`);
    }
    this.points = points; this.columns = columns; this.rows = rows;
    const f = this.frames = new Float64Array(columns * rows * 9), s = this.shares = new Float64Array(f.length);
    netFrames(points, columns, rows, f, wrap);
    for (let w = 0; w < f.length; w += 9) {
      const ax = f[w], ay = f[w + 1], az = f[w + 2], bx = f[w + 3], by = f[w + 4], bz = f[w + 5], nx = f[w + 6], ny = f[w + 7], nz = f[w + 8];
      const x = by * nz - bz * ny, y = bz * nx - bx * nz, z = bx * ny - by * nx, area = ax * x + ay * y + az * z, half = 0.5 / area;
      if (!(area > 1e-10 && Number.isFinite(area))) fail(`${where}: the neighbours of point ${w / 9} give an area of ${area}, expected a finite area above 1e-10`);
      s[w] = x * half; s[w + 1] = y * half; s[w + 2] = z * half;
      s[w + 3] = (ny * az - nz * ay) * half; s[w + 4] = (nz * ax - nx * az) * half; s[w + 5] = (nx * ay - ny * ax) * half;
      s[w + 6] = nx; s[w + 7] = ny; s[w + 8] = nz;
    }
  }

  /**
   * Where a place has to be put so that it is drawn at `place` in the net as it was made. It follows points `joints` with
   * `weights`, four of each from `at` on. `normal` is changed likewise; its length means nothing.
   */
  hang(place: number[], normal: number[], joints: ArrayLike<number>, weights: ArrayLike<number>, at: number): void {
    // The shares keep the rest normals even after write has replaced the frames with a later pose.
    const { points: p, shares: f } = this;
    // The net as it was made takes a way d from a point to (d + n (n · d)) / 2: solved here for the sum over four points.
    let xx = 1, xy = 0, xz = 0, yy = 1, yz = 0, zz = 1, x = 0, y = 0, z = 0;
    for (let k = at; k < at + 4; k++) {
      const share = weights[k], o = joints[k] * 3, w = o * 3 + 6;
      if (!(share > 0)) continue;
      const nx = f[w], ny = f[w + 1], nz = f[w + 2], high = nx * p[o] + ny * p[o + 1] + nz * p[o + 2];
      xx += share * nx * nx; xy += share * nx * ny; xz += share * nx * nz; yy += share * ny * ny; yz += share * ny * nz; zz += share * nz * nz;
      x += share * (nx * high - p[o]); y += share * (ny * high - p[o + 1]); z += share * (nz * high - p[o + 2]);
    }
    const a = yy * zz - yz * yz, b = xz * yz - xy * zz, c = xy * yz - xz * yy, d = xx * zz - xz * xz, e = xy * xz - xx * yz, g = xx * yy - xy * xy, whole = 1 / (xx * a + xy * b + xz * c);
    const solve = (out: number[], u: number, v: number, w: number): void => { out[0] = (a * u + b * v + c * w) * whole; out[1] = (b * u + d * v + e * w) * whole; out[2] = (c * u + e * v + g * w) * whole; };
    solve(place, 2 * place[0] + x, 2 * place[1] + y, 2 * place[2] + z);
    solve(normal, normal[0], normal[1], normal[2]);
  }

  /**
   * Poses a whole net for all of its patches. The input points are in world space, row by row. Each joint transforms
   * a vertex into the space of the object at `origin`. The output starts at a float offset and runs down each column
   * in turn, 12 floats per joint (three rows of four). A patch starts at joint `firstFloat / 12 + patch.firstJoint`.
   */
  write(pose: Float64Array, origin: Float64Array, out: Float32Array, firstFloat: number): void {
    const { columns, rows, points: rest, frames: f, shares: g } = this, count = columns * rows;
    if (pose.length !== rest.length || origin.length < 3) {
      fail(`cloth: pose and origin have ${pose.length} and ${origin.length} numbers, expected ${rest.length} and at least 3`);
    }
    if (!Number.isInteger(firstFloat) || firstFloat < 0 || firstFloat + count * 12 > out.length) {
      fail(`cloth: writing ${count * 12} floats at offset ${firstFloat} needs an integer offset from 0 and space in the ${out.length} floats`);
    }
    netFrames(pose, columns, rows, f, this.wrap);
    for (let i = 0; i < count; i++) {
      const column = i % columns, w = i * 9, o = i * 3, m = firstFloat + (column * rows + (i - column) / columns) * 12;
      const x = rest[o], y = rest[o + 1], z = rest[o + 2];
      // Each frame carries the two thread offsets and the height from hang. Translate about this point of the net.
      for (let r = 0; r < 3; r++) {
        const a = f[w + r], b = f[w + 3 + r], c = f[w + 6 + r];
        const mx = a * g[w] + b * g[w + 3] + c * g[w + 6];
        const my = a * g[w + 1] + b * g[w + 4] + c * g[w + 7];
        const mz = a * g[w + 2] + b * g[w + 5] + c * g[w + 8];
        const at = m + r * 4;
        out[at] = mx; out[at + 1] = my; out[at + 2] = mz;
        out[at + 3] = pose[o + r] - origin[r] - mx * x - my * y - mz * z;
      }
    }
  }
}
