import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMeshGrid, projectQuad, updateRope } from '../../src/2d/index.ts';

const texture = { width: 23, height: 7 };

test('projection matches the full per-vertex homography down to signed float32 zeros', () => {
  for (const [columns, rows] of [[2, 2], [6, 8], [16, 3], [29, 11]]) {
    const mesh = createMeshGrid(texture, columns, rows);
    const uv = mesh.uvs.slice(), indices = mesh.indices.slice();
    for (const quad of [
      [3, -0, 7, -0, 11, 6, 0, 6],
      [-9.5, 1, 21, 1, 20.25, 1.125, -0, 1.125],
      [0, -0, 2, 0, 2, 3, 0, 3],
      [-5, 2, 9.5, 2, 10.1, 7, -8, 8.5],
      [-2, 1, 12, 4, 8, 9, -6, 6],
      [0.01, 0.02, 10.9, 0.01, 4.1, 12.5, 2.98, 11.6],
    ]) {
      const [x, y, a, b, c, d, e, f] = quad;
      const dx = x - a + c - e, dy = y - b + d - f, det = (a - c) * (f - d) - (e - c) * (b - d);
      const g = (dx * (f - d) - dy * (e - c)) / det, h = ((a - c) * dy - (b - d) * dx) / det;
      const expected = new Float32Array(mesh.positions.length);
      for (let k = 0; k < expected.length; k += 2) {
        const u = (k / 2 % columns) / (columns - 1), v = Math.floor(k / 2 / columns) / (rows - 1);
        const w = 1 + g * u + h * v;
        expected[k] = (x + (a - x + g * a) * u + (e - x + h * e) * v) / w;
        expected[k + 1] = (y + (b - y + g * b) * u + (f - y + h * f) * v) / w;
      }
      projectQuad(mesh, columns, quad);
      assert.deepEqual(mesh.positions, expected);
    }
    assert.deepEqual(mesh.uvs, uv);
    assert.deepEqual(mesh.indices, indices);
    assert.throws(() => projectQuad(mesh, columns, [0, 0, 1e40, 0, 1e40, 1, 0, 1]), /invalid vertex/);
  }
});

test('rope matches direct endpoint and central tangents including repeated and reversing points', () => {
  for (const coords of [
    [[0, -0], [1, 1]],
    [[-9.4, 8.1], [1, 2], [-9.4, 8.1], [0, 0], [0, 0]],
    [[1, 2], [1, 2], [4, 3], [5, 7.312], [8.36, 1.2], [8.36, -4.61]],
  ]) {
    const points = coords.map(([x, y]) => ({ x, y })), n = points.length;
    const mesh = createMeshGrid(texture, n, 2);
    const uv = mesh.uvs.slice();
    for (const width of [0, 1.25, 17.312, 1e-10]) {
      const expected = new Float32Array(mesh.positions.length);
      for (let i = 0; i < n; i++) {
        const a = points[Math.max(0, i - 1)], b = points[Math.min(i + 1, n - 1)];
        const x = b.y - a.y, y = a.x - b.x, length = Math.sqrt(x * x + y * y);
        const scale = length > 0 ? 0.5 * width / length : 0;
        expected[i * 2] = points[i].x + x * scale;
        expected[i * 2 + 1] = points[i].y + y * scale;
        expected[(n + i) * 2] = points[i].x - x * scale;
        expected[(n + i) * 2 + 1] = points[i].y - y * scale;
      }
      updateRope(mesh, points, width);
      assert.deepEqual(mesh.positions, expected);
      assert.deepEqual(mesh.uvs, uv);
    }
    assert.throws(() => updateRope(mesh, points, -1), /width/);
    points[n - 1].x = 1e40;
    assert.throws(() => updateRope(mesh, points, 1), /invalid vertex/);
  }
});
