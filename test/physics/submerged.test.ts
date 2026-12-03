import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boxFromHalfExtents, capsuleFromHalfHeight, convexHull, cylinderShape, sphereShape, type Shape } from '../../src/physics/shapes.ts';
import { SUB_AREA, SUB_VOLUME, SUB_X, SUB_Y, SUB_Z, SUBMERGED_SIZE, submergedPlane } from '../../src/physics/submerged.ts';

function submerged(shape: Shape, normal: readonly number[], offset: number): Float64Array {
  const out = new Float64Array(SUBMERGED_SIZE);
  submergedPlane(shape, Float64Array.of(...normal, offset), out);
  return out;
}

function close(actual: number, expected: number, tolerance = 1e-12): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≠ ${expected}`);
}

test('sphere displacement gives the analytic hemisphere volume, centroid and waterplane', () => {
  const radius = 2;
  const s = sphereShape(radius);
  const normal = [0.6, -0.8, 0];
  const half = submerged(s, normal, 0);
  close(half[SUB_VOLUME], s.volume / 2);
  close(half[SUB_X], -3 * radius * normal[0] / 8);
  close(half[SUB_Y], -3 * radius * normal[1] / 8);
  close(half[SUB_Z], 0);
  close(half[SUB_AREA], Math.PI * radius * radius);
  assert.deepEqual([...submerged(s, [0, 1, 0], -radius)], [0, 0, 0, 0, 0]);
  assert.deepEqual([...submerged(s, [0, 1, 0], radius)], [s.volume, 0, 0, 0, 0]);
});

test('the sphere cap formula retains a shallow draft', () => {
  const depth = 1e-10;
  const cap = submerged(sphereShape(1), [0, 1, 0], -1 + depth);
  assert.ok(cap[SUB_VOLUME] > 0);
  close(cap[SUB_VOLUME] / (Math.PI * depth * depth), 1, 1e-6);
  close(cap[SUB_Y], -1, depth);
  close(cap[SUB_AREA] / (2 * Math.PI * depth), 1, 1e-6);
});

test('box displacement starts and ends at the outer extents', () => {
  const b = boxFromHalfExtents(1, 2, 3, 0.1);
  const cap = submerged(b, [0, 1, 0], -1.5);
  close(cap[SUB_VOLUME], 6);
  close(cap[SUB_Y], -1.75);
  close(cap[SUB_AREA], 12);
  assert.deepEqual([...submerged(b, [0, 1, 0], 2)], [b.volume, 0, 0, 0, 0]);
  assert.deepEqual([...submerged(b, [0, 1, 0], -2)], [0, 0, 0, 0, 0]);
});

test('an oblique plane cuts a cube into a triangular prism', () => {
  const root = 1 / Math.sqrt(2);
  const half = submerged(boxFromHalfExtents(1, 1, 1), [root, root, 0], 0);
  close(half[SUB_VOLUME], 4);
  close(half[SUB_X], -1 / 3);
  close(half[SUB_Y], -1 / 3);
  close(half[SUB_Z], 0);
  close(half[SUB_AREA], 4 * Math.sqrt(2));
});

test('a clipped tetrahedral hull keeps its volume and centroid when translated', () => {
  for (const origin of [[0, 0, 0], [512, -1024, 256]]) {
    const [x, y, z] = origin;
    const h = convexHull([x, y, z, x + 1, y, z, x, y + 1, z, x, y, z + 1]);
    const cut = submerged(h, [1, 0, 0], x + 0.5);
    close(cut[SUB_VOLUME], 7 / 48);
    close(cut[SUB_X] - x, 11 / 56);
    close(cut[SUB_Y] - y, 15 / 56);
    close(cut[SUB_Z] - z, 15 / 56);
    close(cut[SUB_AREA], 1 / 8);
  }
});

test('complementary oblique cuts reconstruct the original solid moments', () => {
  const b = boxFromHalfExtents(0.7, 1.2, 1.9);
  const hull = convexHull([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const normal = [2 / 3, -1 / 3, 2 / 3];
  const opposite = normal.map(x => -x);
  for (const shape of [b, hull]) {
    for (const d of [-0.3, 0, 0.18, 0.6]) {
      const wet = submerged(shape, normal, d), dry = submerged(shape, opposite, -d);
      close(wet[SUB_VOLUME] + dry[SUB_VOLUME], shape.volume);
      close(wet[SUB_AREA], dry[SUB_AREA]);
      for (let k = 0; k < 3; k++) {
        close(wet[SUB_VOLUME] * wet[SUB_X + k] + dry[SUB_VOLUME] * dry[SUB_X + k], shape.volume * shape.com[k]);
      }
    }
  }
});

test('cylinder displacement through its axis is a half-disc extruded along the cylinder', () => {
  const c = cylinderShape(1, 4);
  const half = submerged(c, [1, 0, 0], 0);
  close(half[SUB_VOLUME], c.volume / 2);
  close(half[SUB_X], -4 / (3 * Math.PI));
  close(half[SUB_Y], 0);
  close(half[SUB_AREA], 8);
});

test('an oblique cylinder cut gives the moments of a disk swept to a sloping plane', () => {
  const c = cylinderShape(1, 4);
  const half = submerged(c, [0.6, 0.8, 0], 0);
  const slope = 0.6 / 0.8;
  close(half[SUB_VOLUME], c.volume / 2, 1e-7);
  close(half[SUB_X], -slope / 8, 1e-6);
  close(half[SUB_Y], -1 + slope * slope / 16, 1e-6);
  close(half[SUB_AREA], Math.PI / 0.8, 1e-5);
});

test('a capsule cut across the middle combines the lower hemisphere with the barrel', () => {
  const radius = 0.6, half = 1;
  const s = capsuleFromHalfHeight(radius, half);
  const cut = submerged(s, [0, -1, 0], 0);
  const cap = (2 / 3) * Math.PI * radius ** 3;
  const barrel = Math.PI * radius ** 2 * half;
  close(cut[SUB_VOLUME], cap + barrel);
  close(cut[SUB_Y], (cap * (half + 3 * radius / 8) + barrel * half / 2) / (cap + barrel));
  close(cut[SUB_AREA], Math.PI * radius * radius);
});

test('oblique cuts of a capsule conserve the displaced moments and match the derivative of volume', () => {
  const c = capsuleFromHalfHeight(0.4, 0.9);
  const normal = [-0.48, 0.6, 0.64];
  const opposite = normal.map(x => -x);
  const h = 1e-5;
  for (const d of [-0.8, -0.5, 0, 0.51, 0.8]) {
    const wet = submerged(c, normal, d), dry = submerged(c, opposite, -d);
    close(wet[SUB_VOLUME] + dry[SUB_VOLUME], c.volume, 1e-8);
    for (let k = 0; k < 3; k++) close(wet[SUB_VOLUME] * wet[SUB_X + k] + dry[SUB_VOLUME] * dry[SUB_X + k], 0, 1e-8);
    const before = submerged(c, normal, d - h)[SUB_VOLUME];
    const after = submerged(c, normal, d + h)[SUB_VOLUME];
    close(wet[SUB_AREA], (after - before) / (2 * h), 1e-5);
  }
});
