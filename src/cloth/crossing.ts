// Whether two sheets pass through each other as they were made. Nothing can push such a pair apart: a part of each lies on
// the wrong side whatever is done. A scene often has some, where a curtain was put into another one.
import type { Net } from './solve.ts';

/** The points of a net as they hang when nothing moves, and their corners. */
function corners({ home: p }: Net): Float64Array {
  const b = Float64Array.of(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity);
  for (let o = 0; o < p.length; o++) { const k = o % 3; b[k] = Math.min(b[k], p[o]); b[k + 3] = Math.max(b[k + 3], p[o]); }
  return b;
}

/** Whether the line from `a` to `b` meets the triangle c, d, e (Möller and Trumbore, 1997). All are places in lists of points. */
function meets(p: Float64Array, a: number, b: number, q: Float64Array, c: number, d: number, e: number): boolean {
  const x = p[b] - p[a], y = p[b + 1] - p[a + 1], z = p[b + 2] - p[a + 2], ux = q[d] - q[c], uy = q[d + 1] - q[c + 1], uz = q[d + 2] - q[c + 2], vx = q[e] - q[c], vy = q[e + 1] - q[c + 1], vz = q[e + 2] - q[c + 2];
  const hx = y * vz - z * vy, hy = z * vx - x * vz, hz = x * vy - y * vx, det = ux * hx + uy * hy + uz * hz;
  if (det * det < 1e-24) return false;
  const sx = p[a] - q[c], sy = p[a + 1] - q[c + 1], sz = p[a + 2] - q[c + 2], u = (sx * hx + sy * hy + sz * hz) / det;
  if (u < 0 || u > 1) return false;
  const kx = sy * uz - sz * uy, ky = sz * ux - sx * uz, kz = sx * uy - sy * ux, v = (x * kx + y * ky + z * kz) / det, t = (vx * kx + vy * ky + vz * kz) / det;
  return v >= 0 && u + v <= 1 && t >= 0 && t <= 1;
}

/** The threads of `a` against the cells of `b`, both only where `box` is. */
function pierces(a: Net, b: Net, box: Float64Array): boolean {
  const p = a.home, q = b.home, cells: number[] = [], w = b.columns * 3;
  const outside = (list: Float64Array, places: readonly number[]): boolean => {
    for (let k = 0; k < 3; k++) if (places.every((o) => list[o + k] < box[k]) || places.every((o) => list[o + k] > box[k + 3])) return true;
    return false;
  };
  for (let r = 0; r < b.rows - 1; r++) for (let c = 0; c < (b.wrap ? b.columns : b.columns - 1); c++) {
    const o = r * w + c * 3, right = c === b.columns - 1 ? r * w : o + 3;
    if (!outside(q, [o, right, o + w, right + w])) cells.push(o, right);
  }
  if (cells.length === 0) return false;
  for (let i = 0; i < a.count; i++) for (const step of [1, a.columns]) {
    const seam = step === 1 && i % a.columns === a.columns - 1;
    if (seam ? !a.wrap : i + step >= a.count) continue;
    const s = i * 3, t = (seam ? i + 1 - a.columns : i + step) * 3;
    if (outside(p, [s, t])) continue;
    for (let k = 0; k < cells.length; k += 2) {
      const o = cells[k], right = cells[k + 1];
      if (meets(p, s, t, q, o, right, o + w) || meets(p, s, t, q, right, right + w, o + w)) return true;
    }
  }
  return false;
}

/** Load-time code: it looks at every thread where the two are close. */
export function cross(a: Net, b: Net): boolean {
  const u = corners(a), v = corners(b), box = u.map((x, k) => (k < 3 ? Math.max(x, v[k]) : Math.min(x, v[k])));
  if (box[0] > box[3] || box[1] > box[4] || box[2] > box[5]) return false;
  return pierces(a, b, box) || pierces(b, a, box);
}
