// The hard edges of a mesh as line segments, for outlines and debug views.

import { fail } from '../core/assert.ts';
import { triangleCorners } from './mesh-soup.ts';
import type { GeometryInput } from './model.ts';

/** Vertices closer than this share of the mesh's size are one point. */
const WELD = 1e-5;
/** Slack on the cosine, so rounding in float32 positions does not make an edge of a flat quad. */
const COSINE_SLACK = 1e-6;

/** For each vertex, the number of the first vertex within the weld distance of it. */
function weld(positions: ArrayLike<number>): Int32Array {
  const n = positions.length / 3, ids = new Int32Array(n);
  let extent = 0;
  for (let axis = 0; axis < 3; axis++) {
    let min = Infinity, max = -Infinity;
    for (let i = axis; i < positions.length; i += 3) { min = Math.min(min, positions[i]); max = Math.max(max, positions[i]); }
    extent = Math.max(extent, max - min);
  }
  const eps = Math.max(extent * WELD, 1e-12);
  const cells = new Map<string, number[]>();
  for (let v = 0; v < n; v++) {
    const x = positions[3 * v], y = positions[3 * v + 1], z = positions[3 * v + 2];
    const cx = Math.floor(x / eps), cy = Math.floor(y / eps), cz = Math.floor(z / eps);
    let found = -1;
    for (let k = 0; k < 27 && found < 0; k++) {
      const list = cells.get(`${cx + (k % 3) - 1},${cy + (Math.floor(k / 3) % 3) - 1},${cz + Math.floor(k / 9) - 1}`);
      if (list === undefined) continue;
      for (const o of list) {
        if (Math.abs(positions[3 * o] - x) <= eps && Math.abs(positions[3 * o + 1] - y) <= eps && Math.abs(positions[3 * o + 2] - z) <= eps) { found = o; break; }
      }
    }
    if (found < 0) {
      found = v;
      const key = `${cx},${cy},${cz}`, list = cells.get(key);
      if (list === undefined) cells.set(key, [v]);
      else list.push(v);
    }
    ids[v] = found;
  }
  return ids;
}

/**
 * The edges of a mesh whose faces meet at more than `angle`, and its borders (edges of one face only), as line
 * segments: six numbers each, x, y, z of both ends, ready for a `lines` set. Vertices are welded by position, so
 * the separate faces of a box or a UV seam do not count as borders. Triangles with no area are ignored. Allocates.
 * @param mesh A Geometry or the arrays given to buildMesh.
 * @param angle Radians between the two faces' normals, 0 to π (default 1°).
 * @throws EngineError on arrays that are not triangles, or an angle outside 0 to π.
 * @example
 * const outline = scene.createLines({ kind: 'lines', positions: geometry.edges(geometry.box(), Math.PI / 6) });
 */
export function edges(mesh: GeometryInput, angle = Math.PI / 180): Float32Array {
  const fn = 'edges';
  if (!(angle >= 0 && angle <= Math.PI)) fail(`${fn}: angle is ${angle}, not radians from 0 to π`);
  const corners = triangleCorners(fn, mesh), p = mesh.positions, ids = weld(p);
  const found = new Map<string, { a: number; b: number; normals: number[][] }>();
  for (let t = 0; t < corners.length; t += 3) {
    const a = ids[corners[t]], b = ids[corners[t + 1]], c = ids[corners[t + 2]];
    if (a === b || b === c || c === a) continue;
    const ux = p[3 * b] - p[3 * a], uy = p[3 * b + 1] - p[3 * a + 1], uz = p[3 * b + 2] - p[3 * a + 2];
    const vx = p[3 * c] - p[3 * a], vy = p[3 * c + 1] - p[3 * a + 1], vz = p[3 * c + 2] - p[3 * a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz);
    if (length === 0) continue;
    const normal = [nx / length, ny / length, nz / length];
    for (const [i, j] of [[a, b], [b, c], [c, a]]) {
      const key = i < j ? `${i},${j}` : `${j},${i}`, edge = found.get(key);
      if (edge === undefined) found.set(key, { a: i, b: j, normals: [normal] });
      else edge.normals.push(normal);
    }
  }
  const limit = Math.cos(angle) - COSINE_SLACK, out: number[] = [];
  for (const { a, b, normals } of found.values()) {
    const sharp = normals.length === 1
      || normals.some((m, i) => normals.some((n, j) => j > i && m[0] * n[0] + m[1] * n[1] + m[2] * n[2] < limit));
    if (sharp) out.push(p[3 * a], p[3 * a + 1], p[3 * a + 2], p[3 * b], p[3 * b + 1], p[3 * b + 2]);
  }
  return Float32Array.from(out);
}
