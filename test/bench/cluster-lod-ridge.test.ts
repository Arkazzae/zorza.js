import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh, openPack, openPackStream } from '../../src/index.ts';
import { albedo, elevation, ridge, side, terrainContent, textureSize } from '../../examples/terrain-check/ridge.ts';
import { decodeClusterLodArchive } from '../../bench/cluster-lod/archive.ts';
import { auditClusterLodCut } from '../../bench/cluster-lod/audit.ts';
import { buildClusterLod } from '../../bench/cluster-lod/builder.ts';
import { checkRanges } from '../../bench/cluster-lod/check.ts';
import { proveClusterLodFullCut } from '../../bench/cluster-lod/full-cut.ts';
import { digest, fingerprint, readTree } from '../../bench/cluster-lod/inputs.ts';
import { encodeClusterLodArchive } from '../../bench/cluster-lod/offline.ts';
import { packedRidge, packRidge, options } from '../../bench/cluster-lod/prepare.ts';
import { copyCut, prepareRanges, sharedRanges } from '../../bench/cluster-lod/ranges.ts';
import { createClusterLodSelector } from '../../bench/cluster-lod/selector.ts';
import { viewpoint } from '../../bench/cluster-lod/track.ts';

const heightMap = elevation(), src = ridge(heightMap), bytes = packRidge(src);

test('terrain: same packed records across both delivery paths after abort and retry', async () => {
  const ordinary = await openPack(bytes);
  const a = (await ordinary.content()).meshes[0];
  const end = ordinary.toc.sections[0].offset + ordinary.toc.sections[0].length;
  let queue!: ReadableStreamDefaultController<Uint8Array>;
  const partial = await openPackStream(new ReadableStream({ start(c) { queue = c; c.enqueue(bytes.slice(0, end)); } }));
  await partial.section(0);
  queue.error(new Error('cancelled terrain load'));
  await assert.rejects(partial.done, /cancelled/);
  const truncated = await openPackStream(new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, end)); c.close(); } }));
  await assert.rejects(truncated.done, /stream ended/);
  const retry = await openPackStream(new ReadableStream({
    start(c) { c.enqueue(bytes.slice(0, end)); c.enqueue(bytes.slice(end)); c.close(); },
  }));
  const b = (await retry.content()).meshes[0];
  await retry.done;
  assert.equal(await fingerprint(a), await fingerprint(b));
  const packed = packedRidge(src, a);
  assert.equal(packed.indices.length, side * side * 6);
  assert.equal(a.vertexCount, (side + 2) * (side + 1));
  assert.throws(() => ridge(heightMap.slice(2)), /sample count/);
  const pixels = albedo();
  assert.equal(pixels.length, textureSize * textureSize * 4);
  assert.equal(terrainContent([a], pixels, true, true).materials?.[3].alphaMode, 'blend');
  assert.throws(() => terrainContent([a], pixels.slice(0, 4), false, false), /byte count/);
});

test('terrain: unsupported partitions and bad indices cannot silently change the vertex domain', async () => {
  const plain = buildMesh(src), split = buildMesh({ ...src, tangents: undefined });
  assert.ok(split.vertexCount > plain.vertexCount);
  assert.throws(() => packedRidge(src, split), /split/);
  assert.throws(() => packedRidge(src, { ...plain, indexFormat: 'uint32' }), /index format/);
  await assert.rejects(readTree({ ...plain, indexFormat: 'uint32' }, new Uint8Array(), { files: {}, revision: '', source: '' }), /16-bit/);
  assert.throws(() => copyCut(plain, 'invalid', Uint32Array.of(0, 1, plain.vertexCount)), /outside/);
  const unsupported = { ...plain, attributes: [{ name: 'wind', size: 1 as const, data: new Uint8Array(plain.vertexCount * 4) }] };
  await assert.rejects(readTree(unsupported, new Uint8Array(), { files: {}, revision: '', source: '' }), /static opaque primitive/);
  assert.deepEqual(prepareRanges(unsupported, null, 'shared', false).meshes, [unsupported]);
});

test('Cluster LOD: verified source, exact shortcut, near plane, mixed and far cuts, stale or damaged data', async () => {
  const mesh = (await (await openPack(bytes)).content()).meshes[0];
  const packed = packedRidge(src, mesh), built = buildClusterLod(packed, options);
  assert.equal(built.fallbackReason, null);
  const archive = encodeClusterLodArchive(packed, built);
  const manifest = { source: await fingerprint(mesh), revision: 'test',
    files: { 'ridge.clusterlod': { bytes: archive.length, sha256: await digest(archive) } } };
  const tree = await readTree(mesh, archive, manifest);
  assert.throws(() => decodeClusterLodArchive(archive.slice(0, -4)), /archive/);
  const changed = mesh.vertices.slice();
  changed[13] ^= 1; // tangent byte only, all counts still match
  await assert.rejects(readTree({ ...mesh, vertices: changed }, archive, manifest), /Stale/);
  await assert.rejects(readTree(mesh, archive.slice(1), manifest), /Corrupt/);
  const selector = createClusterLodSelector(tree), shared = sharedRanges(tree);
  const full = proveClusterLodFullCut(tree);
  assert.ok(full);
  const near = viewpoint(0, 1280, 720), far = viewpoint(60, 1280, 720);
  assert.ok(full(selector.select(near, undefined, 9)));
  assert.ok(full(selector.select({ ...far, near: 120 }, undefined, 9)), 'keep detail at near plane');
  const mixed = selector.select(viewpoint(29, 1280, 720), undefined, 9);
  const audit = auditClusterLodCut(tree, mixed);
  assert.ok(audit.valid, audit.issues.join());
  assert.ok(audit.sourceAttributeOpenEdges > audit.sourceOpenEdges, 'two UV charts');
  assert.ok(checkRanges(tree, mixed, shared) < mixed.count);
  const copied = copyCut(mesh, 'patch', tree.indices.slice(0, 3));
  assert.deepEqual(copied.vertices.subarray(0, 24), mesh.vertices.subarray(24 * tree.indices[0], 24 * (tree.indices[0] + 1)));
  const triangles = mixed.triangles;
  const object = selector.select(viewpoint(29, 1280, 720), undefined, 9, 'object');
  assert.ok(triangles < object.triangles);
  assert.equal(selector.select(far, undefined, 9).count, 1);
  assert.equal(selector.select(far, undefined, NaN).original, true);
  const all = prepareRanges(mesh, tree, 'cluster', true);
  assert.ok(prepareRanges(mesh, tree, 'shared', true).geometryBytes < all.geometryBytes);
});

test('the resident terrain selector handles a projection tie, a near-plane crossing and invalid views', () => {
  const bounds = { center: [0, 0, 0], radius: 2 } as const;
  const selector = createClusterLodSelector({
    nodes: [
      { bounds, error: 1, children: [1, 2], indexCount: 3 },
      { bounds, error: 0, children: [], indexCount: 3 },
      { bounds, error: 0, children: [], indexCount: 3 },
    ],
    originalIndices: { length: 6 }, root: 0, fallbackReason: null,
  });
  const view = { position: [0, 0, 3], forward: [0, 0, -1], outputWidth: 100, outputHeight: 100, near: 0.1,
    projection: 'orthographic' as const, orthoHeight: 100 };
  assert.equal(selector.select(view, undefined, 1).count, 1);
  assert.equal(selector.select(view, undefined, 0.99).count, 2);
  for (const z of [0, 2.05]) assert.equal(selector.select({ ...view, position: [0, 0, z] }).count, 2);
  assert.ok(selector.select({ ...view, orthoHeight: 0 }).original);
  assert.ok(selector.select({ ...view, forward: [0, 0, 0] }).original);
});
