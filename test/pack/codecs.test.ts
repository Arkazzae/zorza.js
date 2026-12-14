// The packer without codecs (BuildOptions.codecs absent): every section raw, the same pack otherwise as with Node's
// zlib, and each option that needs a codec refused before any input is read.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PackToc } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack, type BuildOptions, type PackInput } from '../../src/pack/build.ts';
import type { PackCodecs } from '../../src/pack/codecs.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { encodeBc7 } from '../../src/pack/bc.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { foliageGlb } from '../../bench/gen/compressed-pack.ts';
import { doorGlb } from '../../bench/gen/platformer-door.ts';
import { roomGlb } from '../../bench/gen/rooms-check.ts';
import { encodeTestKtx2 } from './ktx2-encode.ts';
import { mulberry32 } from './fixtures.ts';

/** A 32 × 32 × 4 grid whose slices differ by one step: Node's codecs store it with the slice predictor. */
function mist(): Uint8Array {
  const rand = mulberry32(7), slice = new Uint8Array(32 * 32).map(() => Math.floor(rand() * 256));
  const out = new Uint8Array(slice.length * 4);
  for (let z = 0; z < 4; z++) for (let i = 0; i < slice.length; i++) out[z * slice.length + i] = (slice[i] + z) & 255;
  return out;
}

/** Selected nodes, shared and own images, many meshes, and a density volume, over three inputs. */
const inputs = (): PackInput[] => [
  { file: 'door.glb', bytes: doorGlb(), nodes: ['DoorHinge'] },
  { file: 'room.glb', bytes: roomGlb(0), volumes: [{ name: 'mist', file: 'mist.r8', width: 32, height: 32, depth: 4, bytes: mist() }] },
  { file: 'foliage.glb', bytes: foliageGlb() },
];

/** The TOC without what the codecs decide: each section's codec, stored length, offset and CRC, and a volume's predictor. */
function withoutCodecs(toc: PackToc): unknown {
  return {
    ...toc,
    sections: toc.sections.map(({ codec: _c, length: _l, offset: _o, crc32: _crc, ...rest }) => rest),
    volumes: toc.volumes?.map(({ predictor: _p, ...rest }) => rest),
  };
}

test('without codecs every section is raw, and the pack reads as the one made with Node\'s zlib', async () => {
  const plain = buildPack(inputs()), zlib = buildPack(inputs(), { codecs: nodeCodecs });
  assert.ok(plain.toc.sections.every((s) => s.codec === 'raw'));
  assert.ok(zlib.toc.sections.some((s) => s.codec === 'deflate-raw'), 'Node\'s zlib deflates some sections');
  assert.equal(zlib.toc.volumes![0].predictor, 'z-delta', 'and stores the volume with its slice predictor');
  assert.equal(plain.toc.volumes![0].predictor, undefined);
  assert.ok(plain.bytes.length > zlib.bytes.length);
  assert.deepEqual(withoutCodecs(plain.toc), withoutCodecs(zlib.toc));
  assert.deepEqual(plain.warnings, zlib.warnings);
  assert.deepEqual(plain.stats.assets, zlib.stats.assets);

  const [a, b] = [await openPack(plain.bytes), await openPack(zlib.bytes)];
  const volumeSections = new Set(plain.toc.volumes!.map((v) => v.section));
  for (let i = 0; i < plain.toc.sections.length; i++) {
    if (volumeSections.has(i)) continue;
    assert.deepEqual(await a.section(i), await b.section(i), plain.toc.sections[i].name);
  }
  // A predicted section holds slice differences: the density the reader gives back is what both store.
  const [va, vb] = [await a.volume('mist'), await b.volume('mist')];
  assert.deepEqual(va.size, vb.size);
  assert.deepEqual(va.density, vb.density);
  assert.deepEqual(va.density, mist());
});

test('a pack that needs no codec is refused nothing: raw volumes and whole KTX2 variants', () => {
  const rgba = new Uint8Array(8 * 8 * 4).fill(200);
  const ktx2 = encodeTestKtx2({ vkFormat: 146, width: 8, height: 8, levels: [encodeBc7(rgba, 8, 8)] });
  const r = buildPack([{
    file: 'room.glb', bytes: roomGlb(0), textureVariants: [{ image: 0, file: 'floor.ktx2', bytes: ktx2 }],
    volumes: [{ name: 'mist', file: 'mist.r8', width: 32, height: 32, depth: 4, bytes: mist(), codec: 'raw' }],
  }]);
  assert.ok(r.toc.sections.every((s) => s.codec === 'raw'));
  assert.ok(r.toc.textures.some((t) => (t.variants ?? []).length > 0));
});

test('each option that needs a missing codec is refused before the input is read, naming the option and the codec', () => {
  // Not a GLB: a refusal must come before the parser would say so.
  const junk = new Uint8Array([1, 2, 3, 4]);
  const levels = [encodeBc7(new Uint8Array(4 * 4 * 4), 4, 4)];
  const ktx2 = (scheme: number): Uint8Array => encodeTestKtx2({ vkFormat: 146, width: 4, height: 4, levels, scheme });
  const refusals: [string, Partial<PackInput>, BuildOptions, PackCodecs, RegExp][] = [
    ['compress', {}, { compress: ['bc'] }, {}, /^BuildOptions\.compress \(bc\), which makes block-compressed variants from PNG images, needs the inflate codec \(BuildOptions\.codecs\.inflate\)$/],
    ['compress with deflate only', {}, { compress: ['bc'] }, { deflateRaw: nodeCodecs.deflateRaw }, /BuildOptions\.compress .* needs the inflate codec/],
    ['impostor', { impostor: { grid: 2, tile: 8 } }, {}, {}, /^x\.glb: PackInput\.impostor, .* needs the deflateRaw codec \(BuildOptions\.codecs\.deflateRaw\)$/],
    ['impostor with deflate only', { impostor: { grid: 2, tile: 8 } }, {}, { deflateRaw: nodeCodecs.deflateRaw }, /^x\.glb: PackInput\.impostor, .* needs the inflate codec/],
    ['volume from a PNG sheet', { volumes: [{ name: 'v', file: 'v.png', width: 2, height: 2, depth: 2, bytes: junk }] }, {}, {},
      /^x\.glb: PackInput\.volumes 'v', a PNG density sheet \(v\.png\), needs the inflate codec \(BuildOptions\.codecs\.inflate\)$/],
    ['volume stored as deflate-raw', { volumes: [{ name: 'v', file: 'v.r8', width: 2, height: 2, depth: 2, bytes: new Uint8Array(8), codec: 'deflate-raw' }] }, {}, {},
      /^x\.glb: PackInput\.volumes 'v', stored as deflate-raw, needs the deflateRaw codec \(BuildOptions\.codecs\.deflateRaw\)$/],
    ['Zstandard KTX2', { textureVariants: [{ image: 0, file: 'z.ktx2', bytes: ktx2(2) }] }, {}, {},
      /^x\.glb: PackInput\.textureVariants z\.ktx2, supercompressed with Zstandard, needs the zstdDecompress codec \(BuildOptions\.codecs\.zstdDecompress\)$/],
    ['zlib KTX2', { textureVariants: [{ image: 0, file: 'z.ktx2', bytes: ktx2(3) }] }, {}, { zstdDecompress: nodeCodecs.zstdDecompress },
      /^x\.glb: PackInput\.textureVariants z\.ktx2, supercompressed with zlib, needs the inflate codec \(BuildOptions\.codecs\.inflate\)$/],
  ];
  for (const [what, input, options, codecs, message] of refusals) {
    assert.throws(() => buildPack([{ file: 'x.glb', bytes: junk, ...input }], { ...options, codecs }),
      (e: unknown) => e instanceof GlbError && message.test(e.message), what);
  }
  // With every codec the same inputs reach the parser.
  assert.throws(() => buildPack([{ file: 'x.glb', bytes: junk, impostor: { grid: 2, tile: 8 } }], { compress: ['bc'], codecs: nodeCodecs }), /x\.glb: not a GLB/);
});
