// Clustered light assignment against a brute-force reference: every froxel a
// light really reaches must list the light (dense point sampling of each
// point light's sphere and of each spot light's cone inside its range), lists
// stay in ascending light order, directional lights stay out, overflow is
// counted, and changed-range detection is exact.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mat4 from '../../src/core/math/mat4.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { writeLight, LIGHT_DIRECTIONAL, type LightList } from '../../src/render/lights.ts';
import { createLightList } from '../../src/render/lights-webgpu.ts';
import { buildClusters, changedRange, clusterSlice, createClusterGrid, sliceEnd, sliceStart, type ClusterGrid } from '../../src/render/cluster-grid.ts';

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
const device = { createBuffer: () => ({}) } as unknown as GPUDevice;

interface Setup { lights: LightList; view: Float32Array; proj: Float32Array; near: number; ortho: boolean; }

function setup(count: number, seed: number, aspect = 16 / 9, ortho = false): Setup {
  const rng = createRng(seed);
  const lights = createLightList(device, createMemory(), count + 2);
  for (let i = 0; i < count; i++) {
    // Spots with cones on both sides of 45° (the two bounding-sphere cases) and tilted axes.
    const position = [rng() * 60 - 30, rng() * 6, rng() * 60 - 50];
    const direction = [rng() - 0.5, -1, rng() - 0.5];
    const outerAngle = 0.2 + rng() * 1.2;
    const range = 0.5 + rng() * 4;
    writeLight(lights, i, i % 3 === 1
      ? { kind: 'spot', position, direction, innerAngle: outerAngle * 0.8, outerAngle, range }
      : { kind: 'point', position, range });
  }
  writeLight(lights, count, { kind: 'directional', direction: [0.3, -1, 0.2], color: [1, 1, 1], intensity: 3, layer: 0 });
  const near = 0.05;
  const view = mat4.lookAt(mat4.create(), [2, 4, 8], [0, 1, -20], [0, 1, 0]);
  // Orthographic: a view 14 m high, deep enough for every light.
  const proj = ortho ? mat4.orthographicReverseZ(mat4.create(), -7 * aspect, 7 * aspect, -7, 7, near, 200)
    : mat4.perspectiveReverseZ(mat4.create(), 0.9, aspect, near);
  return { lights, view, proj, near, ortho };
}

function cellOf(grid: ClusterGrid, s: Setup, x: number, y: number, z: number): number {
  const v = s.view, p = s.proj;
  const vx = v[0] * x + v[4] * y + v[8] * z + v[12], vy = v[1] * x + v[5] * y + v[9] * z + v[13], vz = v[2] * x + v[6] * y + v[10] * z + v[14];
  const depth = -vz;
  if (depth < s.near) return -1;
  const nx = s.ortho ? p[0] * vx + p[12] : (p[0] * vx) / depth - p[8];
  const ny = s.ortho ? p[5] * vy + p[13] : (p[5] * vy) / depth - p[9];
  if (nx < -1 || nx >= 1 || ny <= -1 || ny > 1) return -1;
  const tx = Math.min(grid.dimX - 1, Math.floor((nx * 0.5 + 0.5) * grid.dimX));
  const ty = Math.min(grid.dimY - 1, Math.floor((0.5 - ny * 0.5) * grid.dimY));
  return (clusterSlice(grid, depth) * grid.dimY + ty) * grid.dimX + tx;
}

function listed(grid: ClusterGrid, cell: number, light: number): boolean {
  const first = grid.grid[cell * 2], n = grid.grid[cell * 2 + 1];
  for (let k = 0; k < n; k++) if (grid.list[first + k] === light) return true;
  return false;
}

test('shared depth boundaries match individual evaluations as the light range changes', () => {
  const sparse = createClusterGrid(20000), dense = createClusterGrid(20000);
  for (const seed of [3, 5, 9]) {
    // The last light is directional. It crosses the threshold without contributing to the local grid.
    const s = setup(dense.dimZ - 1, seed);
    for (const grid of [sparse, dense]) {
      const count = grid === sparse ? grid.dimZ - 1 : grid.dimZ;
      buildClusters(grid, s.lights.f32, s.lights.u32, count, s.view, s.proj[0], s.proj[5], s.near);
      assert.equal(grid.overflow, 0);
      assert.ok(grid.entries > 0);
    }
    assert.equal(dense.entries, sparse.entries);
    assert.deepEqual(dense.grid, sparse.grid);
    assert.deepEqual(dense.list.subarray(0, dense.entries), sparse.list.subarray(0, sparse.entries));
  }
});

test('cluster assignment is conservative against dense sampling of every light sphere, in perspective and orthographic views', () => {
  const cases = [[1, 16 / 9, false, 0, 0], [2, 2560 / 1664, false, -0.5, 0.4],
    [3, 0.6, false, 0, 0], [4, 16 / 9, true, 0.4, -0.3], [5, 0.6, true, 0, 0]] as const;
  for (const [seed, aspect, ortho, shiftX, shiftY] of cases) {
    const s = setup(300, seed, aspect, ortho);
    s.proj[ortho ? 12 : 8] = ortho ? shiftX : -shiftX;
    s.proj[ortho ? 13 : 9] = ortho ? shiftY : -shiftY;
    const grid = createClusterGrid(200000);
    const n = buildClusters(grid, s.lights.f32, s.lights.u32, s.lights.count, s.view, s.proj[0], s.proj[5], s.near, ortho, shiftX, shiftY);
    assert.equal(grid.overflow, 0);
    assert.ok(n > 0);
    const rng = createRng(seed + 100);
    let samples = 0;
    for (let i = 0; i < 300; i++) {
      const o = i * 16;
      const cx = s.lights.f32[o], cy = s.lights.f32[o + 1], cz = s.lights.f32[o + 2], r = s.lights.f32[o + 3];
      const spot = s.lights.kind[i] === 1;
      const ax = s.lights.f32[o + 8], ay = s.lights.f32[o + 9], az = s.lights.f32[o + 10];
      const cosOuter = -s.lights.f32[o + 7] / s.lights.f32[o + 11];
      for (let k = 0; k < 600; k++) {
        // Points in the ball, biased to the surface where misses would show; for spots only
        // points inside the outer cone (the spot term is zero elsewhere).
        let x = rng() * 2 - 1, y = rng() * 2 - 1, z = rng() * 2 - 1;
        const l = Math.hypot(x, y, z) || 1;
        if (spot && (x * ax + y * ay + z * az) / l < cosOuter) continue;
        const t = k % 2 === 0 ? 0.999 : Math.cbrt(rng());
        x = (x / l) * t * r; y = (y / l) * t * r; z = (z / l) * t * r;
        const cell = cellOf(grid, s, cx + x, cy + y, cz + z);
        if (cell < 0) continue;
        samples++;
        assert.ok(listed(grid, cell, i), `light ${i} missing from cell ${cell}`);
      }
    }
    assert.ok(samples > 10000, `only ${samples} samples on screen`);
  }
});

test('cluster lists: ascending light order, no directional lights, tight enough', () => {
  const s = setup(300, 7);
  const grid = createClusterGrid(200000);
  buildClusters(grid, s.lights.f32, s.lights.u32, s.lights.count, s.view, s.proj[0], s.proj[5], s.near);
  let total = 0;
  for (let c = 0; c < grid.cells; c++) {
    const first = grid.grid[c * 2], n = grid.grid[c * 2 + 1];
    total += n;
    for (let k = 0; k < n; k++) {
      const li = grid.list[first + k];
      assert.notEqual(s.lights.kind[li], LIGHT_DIRECTIONAL);
      if (k > 0) assert.ok(grid.list[first + k - 1] < li, 'ascending order');
    }
    if (c > 0) assert.equal(first, grid.grid[(c - 1) * 2] + grid.grid[(c - 1) * 2 + 1]);
  }
  assert.equal(total, grid.entries);
  // Reference: a cell's view-space AABB against each sphere. The assignment may add cells
  // (it bounds a slice's discs by a rectangle) but should stay within a small factor.
  const v = s.view;
  let reference = 0;
  for (let i = 0; i < 300; i++) {
    const o = i * 16;
    const x = s.lights.f32[o], y = s.lights.f32[o + 1], z = s.lights.f32[o + 2], r = s.lights.f32[o + 3];
    const cx = v[0] * x + v[4] * y + v[8] * z + v[12], cy = v[1] * x + v[5] * y + v[9] * z + v[13], d = -(v[2] * x + v[6] * y + v[10] * z + v[14]);
    for (let sl = 0; sl < grid.dimZ; sl++) {
      const za = Math.max(sliceStart(grid, sl), s.near), zb = Math.min(sliceEnd(grid, sl), 1e4);
      for (let ty = 0; ty < grid.dimY; ty++) for (let tx = 0; tx < grid.dimX; tx++) {
        const nx0 = (tx / grid.dimX) * 2 - 1, nx1 = ((tx + 1) / grid.dimX) * 2 - 1;
        const ny1 = 1 - (ty / grid.dimY) * 2, ny0 = 1 - ((ty + 1) / grid.dimY) * 2;
        const xs = [nx0 * za / s.proj[0], nx1 * za / s.proj[0], nx0 * zb / s.proj[0], nx1 * zb / s.proj[0]];
        const ys = [ny0 * za / s.proj[5], ny1 * za / s.proj[5], ny0 * zb / s.proj[5], ny1 * zb / s.proj[5]];
        const qx = Math.max(Math.min(...xs), Math.min(cx, Math.max(...xs))), qy = Math.max(Math.min(...ys), Math.min(cy, Math.max(...ys)));
        const qz = Math.max(za, Math.min(d, zb));
        if ((qx - cx) ** 2 + (qy - cy) ** 2 + (qz - d) ** 2 <= r * r) reference++;
      }
    }
  }
  assert.ok(grid.entries <= reference * 1.6, `${grid.entries} pairs vs ${reference} AABB-overlapping cells`);
});

test('cluster overflow is clamped and counted', () => {
  const s = setup(200, 9);
  const grid = createClusterGrid(100);
  const n = buildClusters(grid, s.lights.f32, s.lights.u32, s.lights.count, s.view, s.proj[0], s.proj[5], s.near);
  assert.equal(n, 100);
  assert.ok(grid.overflow > 0);
  let total = 0;
  for (let c = 0; c < grid.cells; c++) total += grid.grid[c * 2 + 1];
  assert.equal(total, 100);
});

test('changedRange finds the exact differing span', () => {
  const a = new Uint32Array([1, 2, 3, 4, 5, 6]), b = a.slice();
  const out = new Int32Array(2);
  changedRange(a, b, 6, out);
  assert.ok(out[1] <= out[0]);
  b[2] = 9; b[4] = 9;
  changedRange(a, b, 6, out);
  assert.deepEqual([...out], [2, 5]);
  changedRange(a, b, 2, out);
  assert.ok(out[1] <= out[0]);
});
