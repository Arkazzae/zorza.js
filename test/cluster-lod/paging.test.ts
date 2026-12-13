import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDirectory, makePages, pageCache, readPage } from '../../bench/cluster-lod/pages.ts';
import { createClusterLodSelector } from '../../bench/cluster-lod/selector.ts';
import type { ClusterLodTree } from '../../bench/cluster-lod/types.ts';

const sphere = { center: [0, 0, 0], radius: 2 } as const;
const source = new Uint32Array([0, 1, 2, 0, 2, 3]);
const tree: ClusterLodTree = {
  nodes: [
    { bounds: sphere, error: 1, children: [1, 2], indexOffset: 0, indexCount: 3, sourceTriangles: new Uint32Array([0, 1]) },
    { bounds: sphere, error: 0, children: [], indexOffset: 3, indexCount: 3, sourceTriangles: new Uint32Array([0]) },
    { bounds: sphere, error: 0, children: [], indexOffset: 6, indexCount: 3, sourceTriangles: new Uint32Array([1]) },
  ],
  indices: new Uint32Array([0, 1, 3, ...source]), originalIndices: source, root: 0, material: 0, fallbackReason: null,
  positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]), normals: new Float32Array(12), uvs: new Float32Array(8),
};
const coarse = { nodes: new Uint32Array([0]), count: 1, original: false, triangles: 1 };
const fine = { nodes: new Uint32Array([1, 2]), count: 2, original: false, triangles: 2 };

async function fixture() {
  const pages: Uint8Array[] = [];
  const dir = await makePages(tree, 'ridge', async (id, bytes) => { pages[id] = bytes; });
  return { dir, pages, read: async (id: number) => pages[id] };
}

test('Cluster LOD only publishes complete cuts while evicting under byte limits', async () => {
  const { dir, read } = await fixture();
  const cache = pageCache(dir, 4, 12, 6, read), target = new Uint16Array(6).fill(9);
  await cache.load([coarse]);
  await cache.load([fine, fine]);
  assert.equal(cache.copy(fine, target), 0);
  assert.deepEqual([...target], [9, 9, 9, 9, 9, 9]);
  assert.equal(cache.copy(coarse, target), 3);
  assert.deepEqual([...target].slice(0, 3), [0, 1, 3]);
  await cache.load([fine]);
  assert.equal(cache.copy(fine, target), 6);
  assert.deepEqual([...target], [...source]);
  assert.equal(cache.copy(coarse, target), 0);
  assert.equal(cache.stats.evictions, 1);
  assert.equal(cache.stats.maxRequested, 6);
  assert.equal(cache.stats.peak, 12);
  await cache.load([coarse]);
  assert.equal(cache.copy(coarse, target), 3);
  assert.equal(cache.stats.used, 12);
});

test('Cluster LOD rejects bad pages, quarantines failures and skips impossible cuts', async () => {
  const { dir, pages, read } = await fixture();
  for (const [capacity, allowance] of [[11, 12], [12, 5]]) {
    const cache = pageCache(dir, 4, capacity, allowance, read);
    await cache.load([fine]);
    assert.equal(cache.stats.requests, 0);
  }
  const corrupt = pages[0].slice();
  corrupt[0] ^= 1;
  for (const cache of [
    pageCache(dir, 4, 12, 12, async () => corrupt),
    pageCache(dir, 4, 12, 12, async () => { throw Error('offline'); }),
    pageCache(dir, 3, 12, 12, read), // coarse page has a valid digest and an invalid vertex
  ]) {
    await cache.load([coarse]);
    await cache.load([coarse]);
    assert.equal(cache.stats.requests, 1);
    assert.equal(cache.stats.errors, 1);
    assert.equal(cache.stats.used, 0);
  }
});

test('Cluster LOD cancellation leaves the resident cut intact and permits retry', async () => {
  const { dir, pages } = await fixture();
  const stop = new AbortController();
  const cache = pageCache(dir, 4, 12, 12, async id => { if (id) stop.abort(); return pages[id]; });
  await cache.load([coarse]);
  await cache.load([fine], stop.signal);
  assert.equal(cache.stats.used, 6);
  assert.equal(cache.stats.errors, 0);
  assert.equal(cache.copy(coarse, new Uint16Array(3)), 3);
  await cache.load([fine]);
  assert.equal(cache.copy(fine, new Uint16Array(6)), 6);
});

test('Cluster LOD validates leaf coverage, source identity, orphans and recursion', async () => {
  const { dir } = await fixture();
  assert.equal(checkDirectory(dir, 'ridge', 6), 2);
  assert.throws(() => checkDirectory(dir, 'other', 6));
  assert.throws(() => checkDirectory(dir, 'ridge', 9));
  for (const children of [[1], [1, 1], [0, 2], [1, 3]]) {
    dir.nodes[0] = { ...dir.nodes[0], children };
    assert.throws(() => checkDirectory(dir, 'ridge', 6));
  }
  await assert.rejects(makePages({ ...tree, originalIndices: new Uint32Array(6) }, 'bad', async () => {}));
});

test('Cluster LOD projection handles ties, near crossings, origin and invalid cameras', async () => {
  const { dir } = await fixture();
  const selector = createClusterLodSelector(dir);
  const view = { position: [0, 0, 3], forward: [0, 0, -1], outputWidth: 100, outputHeight: 100, near: 0.1,
    projection: 'orthographic' as const, orthoHeight: 100 };
  assert.equal(selector.select(view, undefined, 1).count, 1);
  assert.equal(selector.select(view, undefined, 0.99).count, 2);
  for (const z of [0, 2.05]) {
    assert.equal(selector.select({ ...view, position: [0, 0, z] }).count, 2);
  }
  assert.ok(selector.select({ ...view, orthoHeight: 0 }).original);
  assert.ok(selector.select({ ...view, forward: [0, 0, 0] }).original);
});

test('Cluster LOD rejects mismatched detail response lengths and missing files', async () => {
  const bytes = new Uint8Array([0, 1, 2, 3]);
  assert.deepEqual(await readPage(new Response(bytes), 4), bytes);
  await assert.rejects(readPage(new Response(bytes), 2), /Oversized/);
  await assert.rejects(readPage(new Response(bytes), 6), /Truncated/);
  await assert.rejects(readPage(new Response(null, { status: 404 }), 4), /Missing/);
});
