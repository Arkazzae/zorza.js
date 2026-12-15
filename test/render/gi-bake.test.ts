import assert from 'node:assert/strict';
import test from 'node:test';
import { bakeGrid, readBake, sourceFingerprint } from '../../bench/gi/bake.ts';
import { createDiffuseGi, type DiffuseGiOptions } from '../../src/gi/index.ts';
import { packIrradianceField } from '../../src/render/irradiance-grid.ts';

const triangle = { positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2], albedo: [0.2, 0.4, 0.6], emission: [1, 0.5, 0.25] };
const source: DiffuseGiOptions = {
  bounds: { min: [-1, -2, 0.125], max: [1, 1, 1.75] }, size: [3, 2, 4], maxRayDistance: 8, raysPerProbe: 64,
  meshes: [triangle], lights: [{ kind: 'point', position: [1, 0, 2], intensity: 1 }],
};

test('offline GI round-trips the producer, including directional moments, and accepts a local probe update', async () => {
  const { bytes, sourceHash } = await bakeGrid(source), producer = createDiffuseGi(source);
  assert.equal(bytes.length, 84 + 24 * 132 + 32);
  assert.equal(sourceHash, await sourceFingerprint({ ...source, meshes: [{ ...triangle, positions: Float64Array.from(triangle.positions) }] }));
  const loaded = await readBake(bytes, sourceHash);
  assert.deepEqual(loaded, producer.bake());
  assert.ok(loaded.irradiance.some(v => v > 0) && loaded.visibility.some(v => v < 1));
  const field = packIrradianceField({ grids: [{ ...loaded, id: 'room', fade: 0.2 }] });
  producer.setMeshTransform(0, [0, 1, 0]);
  const { start, count } = producer.update(5);
  field.write({ ...producer.grid, gridId: 'room', firstProbe: start, probeCount: count });
  assert.equal(field.end - field.first, 5 * 32);
  const updated = packIrradianceField({ grids: [{ ...producer.grid, id: 'room', fade: 0.2 }] });
  assert.deepEqual(field.data, updated.data);
});

test('a bake keeps the probes its producer moved out of geometry and whether its field holds the sky', async () => {
  // A single-sided tetrahedron around the probes at (0, −2, 0.125) and (0, −2, 0.667): both move out of it.
  const closed = { positions: [-1, -2.5, -0.4, 1, -2.5, -0.4, 0, -1, -0.4, 0, -2, 0.9], indices: [0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3], albedo: [0.5, 0.5, 0.5] };
  const lit: DiffuseGiOptions = { ...source, meshes: [closed], sky: [0.25, 0.5, 0.125] };
  const { bytes, sourceHash } = await bakeGrid(lit), expected = createDiffuseGi(lit).bake();
  assert.ok(expected.includesSky && expected.offsets!.some(v => v !== 0));
  assert.deepEqual(await readBake(bytes, sourceHash), expected);
  await assert.rejects(readBake(bytes, await sourceFingerprint(source)), /stale/);
});

test('the bake loader rejects truncated, trailing, unsupported, corrupt and stale files', async () => {
  const { bytes, sourceHash } = await bakeGrid(source);
  for (const n of [0, 83, 115, bytes.length - 1]) await assert.rejects(readBake(bytes.slice(0, n), sourceHash), /size|length/);
  await assert.rejects(readBake(new Uint8Array([...bytes, 0]), sourceHash), /length/);
  const version = bytes.slice();
  version[4]++;
  await assert.rejects(readBake(version, sourceHash), /version/);
  const corrupt = bytes.slice();
  corrupt[123] ^= 1;
  await assert.rejects(readBake(corrupt, sourceHash), /checksum/);
  for (const edited of [
    { ...source, meshes: [{ ...triangle, positions: triangle.positions.map((p, i) => i === 1 ? p + 1e-10 : p) }] },
    { ...source, meshes: [{ ...triangle, indices: [1, 0, 2] }] },
    { ...source, meshes: [{ ...triangle, positions: Float32Array.from(triangle.positions) }] },
    { ...source, meshes: [{ ...triangle, emission: [1, 0.5, 0.5] }] },
    { ...source, lights: [] }, { ...source, raysPerProbe: 32 }, { ...source, maxRayDistance: 4 },
    { ...source, sky: [0, 0, 0] }, { ...source, bounces: 1 },
  ]) await assert.rejects(readBake(bytes, await sourceFingerprint(edited)), /stale/);
});
