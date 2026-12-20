import { fail } from '../core/assert.ts';
import { TriangleBatch, type Mesh2D } from './mesh.ts';
import type { Texture2D } from './scene.ts';

/** A grid of columns × rows vertices covering the texture in world units. */
export function createMeshGrid(texture: Texture2D, columns: number, rows: number, layer = 0): Mesh2D {
  if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 2 || rows < 2 || columns * rows > 0x7fffffff / 24) {
    fail('2D grid: expected at least two rows and columns within the buffer limit');
  }
  // Disjoint views retain separate dirty flags. A draw changing both can send their full span once.
  const pairs = columns * rows * 2, coords = new Float32Array(2 * pairs);
  const positions = coords.subarray(0, pairs), uvs = coords.subarray(pairs);
  const indices = new Uint32Array((columns - 1) * (rows - 1) * 6);
  let k = 0;
  for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
    const i = y * columns + x, u = x / (columns - 1), v = y / (rows - 1);
    positions[i * 2] = u * texture.width;
    positions[i * 2 + 1] = v * texture.height;
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
    if (x + 1 < columns && y + 1 < rows) {
      indices[k++] = i; indices[k++] = i + 1; indices[k++] = i + columns;
      indices[k++] = i + 1; indices[k++] = i + columns + 1; indices[k++] = i + columns;
    }
  }
  return new TriangleBatch({ positions, uvs, indices, texture, layer }, coords);
}

/** Bend a two-row grid around a polyline. Each column spans the ribbon's width. */
export function updateRope(mesh: Mesh2D, points: readonly { x: number; y: number }[], width: number): void {
  const p = mesh.positions, n = points.length;
  if (n < 2 || p.length !== n * 4 || !(width >= 0 && Number.isFinite(width))) fail('2D rope: expected a two-row grid and finite width');
  const half = width * 0.5, second = n * 2, first = points[0];
  let px = first.x, py = first.y, prevX = px, prevY = py;
  for (let i = 0; i < n; i++) {
    let nx = px, ny = py;
    if (i + 1 < n) {
      const next = points[i + 1];
      nx = next.x;
      ny = next.y;
    }
    const x = ny - prevY, y = prevX - nx, length = Math.sqrt(x * x + y * y);
    const scale = length > 0 ? half / length : 0;
    const ox = x * scale, oy = y * scale, k = i * 2;
    p[k] = px + ox; p[k + 1] = py + oy;
    p[second + k] = px - ox; p[second + k + 1] = py - oy;
    prevX = px; prevY = py;
    px = nx; py = ny;
  }
  mesh.changed('positions');
}

/** Project a grid onto a convex quad. Supply xy pairs clockwise from the top left. UVs stay editable. */
export function projectQuad(mesh: Mesh2D, columns: number, corners: ArrayLike<number>): void {
  const p = mesh.positions, rows = p.length / (2 * columns);
  if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 2 || rows < 2 || corners.length !== 8) fail('2D projection: invalid grid or corners');
  const x = corners[0], y = corners[1], a = corners[2], b = corners[3], c = corners[4], d = corners[5], e = corners[6], f = corners[7];
  const dx = x - a + c - e, dy = y - b + d - f, det = (a - c) * (f - d) - (e - c) * (b - d);
  const g = (dx * (f - d) - dy * (e - c)) / det, h = ((a - c) * dy - (b - d) * dx) / det;
  if (!(Number.isFinite(g + h) && g > -1 && h > -1 && g + h > -1)) fail('2D projection: expected a convex quad');
  const xu = a - x + g * a, yu = b - y + g * b;
  const xv = e - x + h * e, yv = f - y + h * f;
  let k = 0;
  for (let j = 0; j < rows; j++) {
    const v = j / (rows - 1), rx = xv * v, ry = yv * v, rw = h * v;
    // Horizontal rows have one denominator and one y. Adding yu preserves
    // the sign of a zero term. Keep division and the order of the sums.
    if (g === 0 && yu === 0) {
      const w = 1 + rw, py = (y + yu + ry) / w;
      for (let i = 0; i < columns; i++) {
        p[k++] = (x + xu * (i / (columns - 1)) + rx) / w;
        p[k++] = py;
      }
      continue;
    }
    for (let i = 0; i < columns; i++) {
      const u = i / (columns - 1), w = 1 + g * u + rw;
      p[k++] = (x + xu * u + rx) / w;
      p[k++] = (y + yu * u + ry) / w;
    }
  }
  mesh.changed('positions');
}
