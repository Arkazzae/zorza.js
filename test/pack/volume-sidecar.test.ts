import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PackError, validatePackToc } from '../../src/asset/pack-format.ts';
import { openPack, openPackStream } from '../../src/asset/pack-reader.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';

function model(): { file: string; bytes: Uint8Array } {
  const builder = new GltfBuilder();
  const position = builder.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3');
  const mesh = builder.mesh({ primitives: [{ attributes: { POSITION: position } }] });
  builder.scene([builder.node({ mesh })]);
  return { file: 'terrain.glb', bytes: builder.glb() };
}

test('named volume sidecars round-trip from raw and tiled PNG in raw and deflated sections', async () => {
  const width = 3, height = 5, depth = 2;
  const density = Uint8Array.from({ length: width * height * depth }, (_, i) => (19 * i + 79) & 255);
  const rgba = new Uint8Array(density.length * 4);
  for (let z = 0; z < depth; z++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const d = density[(z * height + y) * width + x], i = ((y * depth + z) * width + x) * 4;
        rgba[i] = d; rgba[i + 1] = d; rgba[i + 2] = d; rgba[i + 3] = 255;
      }
    }
  }
  const sheet = encodePng({ width: width * depth, height, rgba });
  const input = model();
  for (const codec of ['raw', 'deflate-raw'] as const) {
    const bytes = buildPack([{ ...input, volumes: [
      { width, height, depth, name: 'mist', file: 'mist.r8', bytes: density, codec },
      { width, height, depth, name: 'cloud', file: 'cloud.png', bytes: sheet, codec },
    ] }], { codecs: nodeCodecs }).bytes;
    const packs = [await openPack(bytes), await openPackStream(new Blob([Uint8Array.from(bytes)]).stream())];
    for (const pack of packs) {
      for (const v of pack.toc.volumes!) {
        assert.equal(pack.toc.sections[v.section].codec, codec);
        assert.equal(v.model, 0);
        const load = await pack.volume(v.name);
        assert.deepEqual(load.size, { width, height, depth });
        assert.deepEqual([...load.density], [...density]);
      }
    }
  }
});

test('ordinary pack bytes are unchanged and invalid density entries fail on load', async () => {
  const input = model(), plain = buildPack([input], { codecs: nodeCodecs });
  assert.deepEqual(buildPack([{ ...input, volumes: [] }], { codecs: nodeCodecs }).bytes, plain.bytes);
  const ordinary = await openPack(plain.bytes);
  await assert.rejects(ordinary.volume('mist'), (error: unknown) => error instanceof PackError && /no volume/.test(error.message));
  const volume = { name: 'mist', file: 'mist.r8', width: 3, height: 5, depth: 2, bytes: new Uint8Array(30) };
  const build = buildPack([{ ...input, volumes: [volume] }], { codecs: nodeCodecs });
  assert.throws(() => buildPack([{ ...input, volumes: [{ ...volume, bytes: new Uint8Array(29) }] }], { codecs: nodeCodecs }), /expected 30 raw R8 bytes/);
  assert.throws(() => buildPack([{ ...input, volumes: [volume, volume] }], { codecs: nodeCodecs }), /nonempty and unique/);
  const bad = structuredClone(build.toc);
  bad.volumes![0].depth = 3;
  assert.throws(() => validatePackToc(bad, 0), (error: unknown) => error instanceof PackError && /holds 30 bytes/.test(error.message));
  const invalid = structuredClone(build.toc);
  invalid.volumes![0].section = invalid.sections.findIndex(section => section.kind === 'vertices');
  assert.throws(() => validatePackToc(invalid, 0), /expected 'volume'/);
  await assert.rejects(openPack(build.bytes.subarray(0, -1)), PackError);
});

test('compressed density can predict adjacent slices and still returns its original R8 bytes', async () => {
  const width = 193, height = 191, depth = 4, slice = width * height;
  const density = new Uint8Array(slice * depth);
  let seed = 0x321f08b7;
  for (let i = 0; i < slice; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    density[i] = seed;
  }
  for (let i = slice; i < density.length; i++) density[i] = density[i - slice] + 1;
  const asset = model();
  const storage = Buffer.alloc(density.length + 37, 127);
  storage.set(density, 19);
  const bytes = storage.subarray(19, 19 + density.length);
  const before = Buffer.from(storage);
  const volume = { name: 'cloud', file: 'cloud.r8', width, height, depth, bytes };
  const compressed = buildPack([{ ...asset, volumes: [{ ...volume, codec: 'deflate-raw' }] }], { codecs: nodeCodecs });
  assert.deepEqual(storage, before);
  const raw = buildPack([{ ...asset, volumes: [{ ...volume, codec: 'raw' }] }], { codecs: nodeCodecs });
  assert.deepEqual(storage, before);
  const entry = compressed.toc.volumes![0];
  assert.equal(entry.predictor, 'z-delta');
  assert.equal(raw.toc.volumes![0].predictor, undefined);
  assert.equal(compressed.toc.sections[entry.section].rawLength, density.length);
  assert.ok(compressed.bytes.length < raw.bytes.length / 2);
  const buffer = await openPack(compressed.bytes);
  const stream = await openPackStream(new Blob([Uint8Array.from(compressed.bytes)]).stream());
  for (const pack of [buffer, stream, await openPack(raw.bytes)]) {
    assert.deepEqual((await pack.volume('cloud')).density, density);
    assert.deepEqual((await pack.volume('cloud')).density, density);
  }
  const invalid = structuredClone(raw.toc);
  invalid.volumes![0].predictor = 'z-delta';
  assert.throws(() => validatePackToc(invalid, 0), PackError);
});

test('aligned predicted volume reads keep stored data and concurrent results independent', async () => {
  const width = 64, height = 16, depth = 5, slice = width * height;
  const density = Uint8Array.from({ length: slice * depth }, (_, i) =>
    ((Math.imul(i % slice, 0x9e3779b9) >>> 24) + 71 * Math.floor(i / slice)) & 255);
  const asset = model();
  const volume = { name: 'mist', file: 'mist.r8', width, height, depth, bytes: density };
  const compressed = buildPack([{ ...asset, volumes: [{ ...volume, codec: 'deflate-raw' }] }], { codecs: nodeCodecs });
  const raw = buildPack([{ ...asset, volumes: [{ ...volume, codec: 'raw' }] }], { codecs: nodeCodecs });
  const entry = compressed.toc.volumes![0];
  assert.equal(entry.predictor, 'z-delta');

  const storage = Buffer.alloc(compressed.bytes.length + 2, 0x88);
  storage.set(compressed.bytes, 1);
  const bytes = storage.subarray(1, -1), before = Buffer.from(storage);
  const reader = await openPack(bytes);
  const stream = await openPackStream(new Blob([Uint8Array.from(bytes)]).stream());
  for (const pack of [reader, stream]) {
    const [first, second, predicted] = await Promise.all([pack.volume('mist'), pack.volume('mist'), pack.section(entry.section)]);
    assert.deepEqual(first.density, density);
    assert.deepEqual(second.density, density);
    assert.notEqual(first.density.buffer, second.density.buffer);
    assert.equal(predicted[slice], 71);
    first.density.fill(0);
    assert.deepEqual((await pack.volume('mist')).density, density);
    assert.equal((await pack.section(entry.section))[slice], 71);
  }
  assert.deepEqual(storage, before);

  const rawPack = await openPack(raw.bytes);
  const result = await rawPack.volume('mist');
  assert.equal(result.density.buffer, raw.bytes.buffer);
  assert.deepEqual(result.density, density);
});
