import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acmr, optimizeVertexCache, reorderVerticesFirstUse } from '../../tools/pack/vcache.ts';
import { grid, mulberry32 } from './fixtures.ts';

/** Triangles as rotation-normalised keys (winding preserved), sorted as a multiset. */
function triangleSet(indices: ArrayLike<number>): string[] {
  const out: string[] = [];
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    const m = Math.min(a, b, c);
    const r = m === a ? [a, b, c] : m === b ? [b, c, a] : [c, a, b];
    out.push(r.join(','));
  }
  return out.sort();
}

function shuffledTriangles(indices: number[], seed: number): Uint32Array {
  const rand = mulberry32(seed);
  const tris: number[][] = [];
  for (let t = 0; t < indices.length; t += 3) tris.push(indices.slice(t, t + 3));
  for (let i = tris.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [tris[i], tris[j]] = [tris[j], tris[i]];
  }
  return Uint32Array.from(tris.flat());
}

test('vertex cache optimisation keeps the triangle set and winding, and lowers ACMR on a shuffled grid', () => {
  const g = grid(64);
  const vertexCount = g.positions.length / 3;
  const input = shuffledTriangles(g.indices, 11);
  const before = acmr(input, vertexCount);
  const out = optimizeVertexCache(input, vertexCount);
  const after = acmr(out, vertexCount);
  assert.deepEqual(triangleSet(out), triangleSet(input));
  assert.ok(before > 2, `shuffled ACMR ${before}`);
  assert.ok(after < 0.8, `optimised ACMR ${after}`);
});

test('vertex cache optimisation lowers ACMR of a row-ordered grid wider than the cache', () => {
  const g = grid(200, 4);
  const vertexCount = g.positions.length / 3;
  const input = Uint32Array.from(g.indices);
  const before = acmr(input, vertexCount);
  const out = optimizeVertexCache(input, vertexCount);
  const after = acmr(out, vertexCount);
  assert.deepEqual(triangleSet(out), triangleSet(input));
  assert.ok(after < before * 0.8, `row order ${before} → ${after}`);
});

test('acmr counts FIFO misses per triangle', () => {
  assert.equal(acmr(new Uint32Array([0, 1, 2]), 3), 3);
  assert.equal(acmr(new Uint32Array([0, 1, 2, 2, 1, 3]), 4), 2);
  assert.equal(acmr(new Uint32Array(0), 0), 0);
  // Cache of 3: vertex 0 is evicted by 3, 4, 5.
  assert.equal(acmr(new Uint32Array([0, 1, 2, 3, 4, 5, 0, 1, 2]), 6, 3), 3);
});

test('first-use reorder numbers vertices by first reference and keeps their bytes', () => {
  const stride = 4;
  const vertices = new Uint8Array([0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 9, 9, 9, 9]);
  const indices = new Uint32Array([3, 1, 0, 0, 1, 2]);
  const r = reorderVerticesFirstUse(vertices, stride, indices);
  assert.equal(r.vertexCount, 4); // vertex 4 is unreferenced and dropped
  assert.deepEqual([...r.indices], [0, 1, 2, 2, 1, 3]);
  for (let i = 0; i < indices.length; i++) {
    assert.deepEqual(
      [...r.vertices.subarray(r.indices[i] * stride, r.indices[i] * stride + stride)],
      [...vertices.subarray(indices[i] * stride, indices[i] * stride + stride)],
    );
  }
});
