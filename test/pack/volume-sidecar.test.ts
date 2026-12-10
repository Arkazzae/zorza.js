import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PackError, validatePackToc } from '../../src/asset/pack-format.ts';
import { openPack, openPackStream } from '../../src/asset/pack-reader.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { buildPack } from '../../tools/pack/build.ts';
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
    ] }]).bytes;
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
  const input = model(), plain = buildPack([input]);
  assert.deepEqual(buildPack([{ ...input, volumes: [] }]).bytes, plain.bytes);
  const ordinary = await openPack(plain.bytes);
  await assert.rejects(ordinary.volume('mist'), (error: unknown) => error instanceof PackError && /no volume/.test(error.message));
  const volume = { name: 'mist', file: 'mist.r8', width: 3, height: 5, depth: 2, bytes: new Uint8Array(30) };
  const build = buildPack([{ ...input, volumes: [volume] }]);
  assert.throws(() => buildPack([{ ...input, volumes: [{ ...volume, bytes: new Uint8Array(29) }] }]), /expected 30 raw R8 bytes/);
  assert.throws(() => buildPack([{ ...input, volumes: [volume, volume] }]), /nonempty and unique/);
  const bad = structuredClone(build.toc);
  bad.volumes![0].depth = 3;
  assert.throws(() => validatePackToc(bad, 0), (error: unknown) => error instanceof PackError && /holds 30 bytes/.test(error.message));
  const invalid = structuredClone(build.toc);
  invalid.volumes![0].section = invalid.sections.findIndex(section => section.kind === 'vertices');
  assert.throws(() => validatePackToc(invalid, 0), /expected 'volume'/);
  await assert.rejects(openPack(build.bytes.subarray(0, -1)), PackError);
});
