import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh, openPack } from '../../src/index.ts';
import { albedo, elevation, ridge } from '../../examples/terrain-check/ridge.ts';
import { decodePng } from '../../tools/bench/png.ts';
import { bakeGrid, readBake, sourceFingerprint } from '../../bench/gi/bake.ts';
import { digest, fingerprint } from '../../bench/cluster-lod/inputs.ts';
import { packRidge } from '../../bench/cluster-lod/prepare.ts';
import { cache, decodeRaw, encodeRaw, inputsFor, verify, type Asset, type Manifest } from '../../bench/terrain/assets.ts';
import { loader, optionalTree } from '../../bench/terrain/load.ts';
import { mip, probeSource, withAlbedo } from '../../bench/terrain/prepare.ts';

const heights = elevation(), src = ridge(heights), bytes = encodeRaw(src), rawMesh = buildMesh(src);

async function fixture() {
  const buffers = new Map<string, Uint8Array>();
  const source = await fingerprint(rawMesh), base = await openPack(packRidge(src));
  const file = async (name: string, data: Uint8Array): Promise<Asset> => {
    buffers.set(name, data);
    return { name, format: name, bytes: data.length, sha256: await digest(data), source };
  };
  const rgba = albedo(), tiers = [];
  for (const size of [128, 32]) {
    const png = mip(rgba, size), pack = await withAlbedo(base, png, size);
    tiers.push({ size, image: await file(size + '.png', png), pack: await file(size + '.bin', pack.bytes) });
  }
  const grid = await bakeGrid(probeSource(src));
  const m: Manifest = { source, packed: await fingerprint((await base.content()).meshes[0]),
    gi: await file('test.zgib', grid.bytes), giFingerprint: grid.sourceHash,
    geometry: await file('terrain.raw', bytes), samples: await file('terrain.i16', heights), tiers };
  return { m, buffers, grid };
}
const assets = fixture();

test('terrain transport: raw layout survives unaligned reads and rejects corrupt streams before upload', async () => {
  const copy = new Uint8Array(bytes.length + 1);
  copy.set(bytes, 1);
  assert.equal(await fingerprint(decodeRaw(copy.subarray(1))), await fingerprint(rawMesh));
  for (const n of [0, 7, 23, bytes.length - 1]) assert.throws(() => decodeRaw(bytes.slice(0, n)), /truncat/i);
  const damaged = bytes.slice(), view = new DataView(damaged.buffer);
  view.setUint32(4, 31, true);
  assert.throws(() => decodeRaw(damaged), /attributes/);
  view.setUint32(4, 15, true);
  view.setUint32(8, 65536, true);
  assert.throws(() => decodeRaw(damaged), /widen/);
  view.setUint32(8, rawMesh.vertexCount, true);
  view.setUint32(damaged.length - 4, rawMesh.vertexCount, true);
  assert.throws(() => decodeRaw(damaged), /Index outside/);
});

test('terrain transport: cancelled and failed work stays out of cache, source changes invalidate hits', async () => {
  const { m } = await assets;
  const abort = new AbortController(), live = new AbortController().signal;
  const store = cache<number>();
  const work = store.load(m.geometry, abort.signal, async () => 1);
  abort.abort();
  await assert.rejects(work, /abort/i);
  await assert.rejects(store.load(m.geometry, live, async () => { throw Error('interrupted'); }), /interrupted/);
  assert.equal(store.size, 0);
  assert.equal(await store.load(m.geometry, live, async () => 2), 2);
  assert.equal(await store.load(m.geometry, live, async () => 3), 2);
  assert.equal(await store.load({ ...m.geometry, source: 'new terrain' }, live, async () => 3), 3);
  assert.equal(store.hits, 1);
});

test('terrain transport: geometry, probes and optional cluster data cannot outlive a same-size source change', async () => {
  const { m, grid } = await assets;
  const altered = heights.slice();
  altered[2] ^= 1;
  const next = ridge(altered);
  const geometry = await fingerprint(buildMesh(next));
  assert.notEqual(geometry, m.source);
  await assert.rejects(verify(m.geometry, bytes, geometry), /Stale/);
  const gi = await readBake(grid.bytes, m.giFingerprint);
  assert.equal(gi.irradiance.length, 4 * 3 * 4 * 18);
  await assert.rejects(readBake(grid.bytes, await sourceFingerprint(probeSource(next))), /source|stale/i);
  const requests: string[] = [];
  const read = async (file: string) => { requests.push(file); return new Response(null, { status: 404 }); };
  const signal = new AbortController().signal;
  assert.equal(await optionalTree(m, rawMesh, read, signal), null);
  assert.deepEqual(requests, []);
  const hierarchy = { ...m.geometry, name: 'missing.clusterlod' };
  assert.equal(await optionalTree({ ...m, hierarchy }, rawMesh, read, signal), null);
  assert.deepEqual(requests, ['missing.clusterlod']);
  const bark: Asset = { ...m.tiers[0].image, name: 'bark', backend: 'webgpu' };
  assert.deepEqual(inputsFor([m.gi, bark], 'webgl2'), [m.gi]);
  assert.deepEqual(inputsFor([m.gi, bark], 'webgpu'), [m.gi, bark]);
});

for (const mode of ['raw', 'height', 'pack', 'stream'] as const) {
  test('terrain transport: ' + mode + ' retry, tier swap, cache hit and matching decoded records', async () => {
    const { m, buffers } = await assets;
    let broken = true;
    const signal = new AbortController().signal;
    const run = loader(m, mode, async name => {
      const file = buffers.get(name)!.slice();
      if (broken && !name.endsWith('.png')) { file[file.length - 1] ^= 3; broken = false; }
      return new Response(file);
    }, async png => {
      const { width, height, rgb } = decodePng(Buffer.from(png));
      const data = new Uint8Array(width * height * 4).fill(255);
      for (let i = 0; i < rgb.length; i++) data[Math.floor(i / 3) * 4 + i % 3] = rgb[i];
      return { width, height, data };
    });
    await assert.rejects(run.load(0, signal), /damaged|checksum/i);
    assert.equal(run.levels.size, 0);
    const full = await run.load(0, signal);
    const small = await run.load(1, signal);
    assert.equal(await run.load(0, signal), full);
    assert.equal(await fingerprint(full.meshes[0]), mode === 'height' || mode === 'raw' ? m.source : m.packed);
    assert.equal(full.meshes[0].submeshes[0].indexCount, src.indices.length);
    assert.notEqual(small.textureKeys[0], full.textureKeys[0]);
    assert.deepEqual(run.records.map(r => r.cached), [false, false, true]);
    assert.deepEqual(run.records.map(r => r.textureBytes), [87380, 5460, 87380]);
    assert.equal(run.records[2].transfers.length, 0);
  });
}
