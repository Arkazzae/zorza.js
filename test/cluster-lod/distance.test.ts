import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TriangleTree, twoSidedDistance } from '../../src/cluster-lod/dag/distance.ts';

test('spatial splits can peel one triangle per node', () => {
  for (const count of [8, 144]) {
    const positions = new Float64Array(count * 9);
    const triangles = Int32Array.from({ length: count * 3 }, (_, i) => i);
    for (let i = 0; i < count; i++) {
      const x = (count === 8 ? 2 : 3) ** i - 1;
      positions.set([x,0,0, x,1,0, x,0,1], 9 * i);
    }
    const tree = new TriangleTree(positions, triangles, count);
    const result = new Float64Array(1);
    for (const i of [0, count - 1]) {
      assert.equal(tree.nearest(positions[9 * i], 0.25, 0.25, -1, result), i);
      assert.equal(result[0], 0);
    }
  }
});

test('matching a later face of a fan skips distance refinement', () => {
  // Each corner of the final face already belongs to a different, disconnected triangle.
  const p = Float64Array.of(0,0,0, 1,0,0, 0,1,0, -1,0,0, 0,-1,0, 2,0,0, 1,-1,0, 0,2,0, -1,1,0);
  const a = Int32Array.of(0,3,4, 1,5,6, 2,7,8, 0,1,2);
  const b = Int32Array.of(1,5,6, 2,7,8, 0,3,4, 1,2,0);
  assert.deepEqual(twoSidedDistance(p, a, b), { lower: 0, upper: 0, queries: 0, splits: 0, capped: 0 });
});
