import { fail } from '../core/assert.ts';
import { createMesh, type Mesh2D } from './mesh.ts';
import type { Texture2D } from './scene.ts';

/** A grid of columns × rows vertices covering the texture in world units. */
export function createMeshGrid(texture: Texture2D, columns: number, rows: number, layer = 0): Mesh2D {
  if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 2 || rows < 2 || columns * rows > 0x7fffffff / 24) {
    fail('2D grid: expected at least two rows and columns within the buffer limit');
  }
  const positions = new Float32Array(columns * rows * 2), uvs = new Float32Array(positions.length);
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
  return createMesh({ positions, uvs, indices, texture, layer });
}

/** Bend a two-row grid around a polyline. Each column spans the ribbon's width. */
export function updateRope(mesh: Mesh2D, points: readonly { x: number; y: number }[], width: number): void {
  const p = mesh.positions, n = points.length;
  if (n < 2 || p.length !== n * 4 || !(width >= 0 && Number.isFinite(width))) fail('2D rope: expected a two-row grid and finite width');
  for (let i = 0; i < n; i++) {
    const prev = points[i ? i - 1 : i], next = points[i + 1 < n ? i + 1 : i], point = points[i];
    const x = next.y - prev.y, y = prev.x - next.x, length = Math.sqrt(x * x + y * y);
    const scale = length > 0 ? 0.5 * width / length : 0;
    p[i * 2] = point.x + x * scale; p[i * 2 + 1] = point.y + y * scale;
    p[(n + i) * 2] = point.x - x * scale; p[(n + i) * 2 + 1] = point.y - y * scale;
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
  let k = 0;
  for (let j = 0; j < rows; j++) {
    const v = j / (rows - 1);
    for (let i = 0; i < columns; i++) {
      const u = i / (columns - 1), w = 1 + g * u + h * v;
      p[k++] = (x + (a - x + g * a) * u + (e - x + h * e) * v) / w;
      p[k++] = (y + (b - y + g * b) * u + (f - y + h * f) * v) / w;
    }
  }
  mesh.changed('positions');
}
