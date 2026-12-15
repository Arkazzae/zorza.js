// The packer without codecs (BuildOptions.codecs absent or partial): its own deflate, inflate and Zstandard decompressor
// (src/pack/deflate.ts, src/pack/inflate.ts, src/pack/zstd.ts) stand in for those the caller leaves out, so every
// option that needed Node's zlib or zstd packs, and the pack reads as the one made with Node's codecs: the same models,
// meshes, materials, textures and decoded sections. Only the container's bytes differ, where compression differs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PackToc } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack, type BuildOptions, type PackInput, type PackResult } from '../../src/pack/build.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { encodeBc7 } from '../../src/pack/bc.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { foliageGlb } from '../../bench/gen/compressed-pack.ts';
import { doorGlb } from '../../bench/gen/platformer-door.ts';
import { roomGlb } from '../../bench/gen/rooms-check.ts';
import { encodeTestKtx2 } from './ktx2-encode.ts';
import { mulberry32 } from './fixtures.ts';

/** A 32 × 32 × 4 grid whose slices differ by one step: stored with the slice predictor. */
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

/** The image sections a PNG encoder of the packer made (impostor atlases): their files differ where compression does. */
function encodedHere(toc: PackToc): Set<number> {
  const out = new Set<number>();
  for (const t of toc.textures) if (t.usages.some((u) => u === 'impostorColor' || u === 'impostorNormal')) out.add(t.section);
  return out;
}

/**
 * The TOC without what compression decides: each section's codec, stored length, offset and CRC, a volume's predictor,
 * and the file length and hash of an image the packer encoded.
 */
function withoutCodecs(toc: PackToc): unknown {
  const encoded = encodedHere(toc);
  return {
    ...toc,
    sections: toc.sections.map(({ codec: _c, length: _l, offset: _o, crc32: _crc, rawLength, ...rest }, i) => (encoded.has(i) ? rest : { ...rest, rawLength })),
    textures: toc.textures.map(({ hash, ...rest }) => (encoded.has(rest.section) ? rest : { ...rest, hash })),
    volumes: toc.volumes?.map(({ predictor: _p, ...rest }) => rest),
  };
}

/** `a` and `b` hold the same content: TOC as above, warnings, stats, decoded sections, PNG atlases by their pixels. */
async function sameContent(a: PackResult, b: PackResult, what: string): Promise<void> {
  assert.deepEqual(withoutCodecs(a.toc), withoutCodecs(b.toc), what);
  assert.deepEqual(a.warnings, b.warnings, what);
  assert.deepEqual(a.stats.assets, b.stats.assets, what);
  const [pa, pb] = [await openPack(a.bytes), await openPack(b.bytes)];
  const encoded = encodedHere(a.toc), volumes = new Set((a.toc.volumes ?? []).map((v) => v.section));
  for (let i = 0; i < a.toc.sections.length; i++) {
    const name = `${what}: ${a.toc.sections[i].name}`;
    if (volumes.has(i)) continue;
    const [sa, sb] = [await pa.section(i), await pb.section(i)];
    if (encoded.has(i)) assert.deepEqual(decodePngPixels(sa, nodeCodecs.inflate), decodePngPixels(sb, nodeCodecs.inflate), name);
    else assert.deepEqual(sa, sb, name);
  }
  // A predicted volume holds slice differences: the density the reader gives back is what both store.
  for (const v of a.toc.volumes ?? []) assert.deepEqual(await pa.volume(v.name), await pb.volume(v.name), `${what}: volume ${v.name}`);
}

test('without codecs the packer compresses with its own deflate, and the pack reads as the one made with Node\'s zlib', async () => {
  const own = buildPack(inputs()), zlib = buildPack(inputs(), { codecs: nodeCodecs });
  assert.ok(own.toc.sections.some((s) => s.codec === 'deflate-raw'), 'its own deflate compresses sections');
  assert.equal(own.toc.volumes![0].predictor, 'z-delta', 'and stores the volume with its slice predictor');
  assert.notDeepEqual(own.bytes, zlib.bytes, 'other bytes');
  assert.ok(own.bytes.length <= zlib.bytes.length * 1.03, `${own.bytes.length} bytes against ${zlib.bytes.length}`);
  await sameContent(own, zlib, 'plain');
  assert.deepEqual((await (await openPack(own.bytes)).volume('mist')).density, mist());
});

test('a codec the caller gives replaces the packer\'s own, and the others stay its own', () => {
  // Node's deflate alone: a plain pack inflates nothing, so it is the CLI's pack byte for byte.
  assert.deepEqual(buildPack(inputs(), { codecs: { deflateRaw: nodeCodecs.deflateRaw } }).bytes, buildPack(inputs(), { codecs: nodeCodecs }).bytes);
  // Node's inflate alone: the variants come from the same pixels, the sections from the packer's own deflate.
  let inflated = 0;
  const counting = (bytes: Uint8Array, maxBytes: number): Uint8Array => { inflated++; return nodeCodecs.inflate(bytes, maxBytes); };
  const foliage = [{ file: 'foliage.glb', bytes: foliageGlb() }];
  const withNode = buildPack(foliage, { compress: ['bc'], codecs: { inflate: counting } });
  assert.equal(inflated, 2, 'both PNG textures decoded by the given inflate');
  assert.deepEqual(withNode.bytes, buildPack(foliage, { compress: ['bc'] }).bytes);
});

test('every option that needed Node\'s zlib packs without codecs, and reads as with Node\'s zlib', async () => {
  const rgba = new Uint8Array(8 * 8 * 4).fill(200);
  const width = 4, height = 4, depth = 3, density = Uint8Array.from({ length: width * height * depth }, (_, i) => (i * 37) & 255);
  const sheet = new Uint8Array(width * depth * height * 4);
  for (let z = 0; z < depth; z++) for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const d = density[(z * height + y) * width + x];
    sheet.set([d, d, d, 255], ((y * depth + z) * width + x) * 4);
  }
  const cases: [string, PackInput[], BuildOptions][] = [
    ['compress', [{ file: 'foliage.glb', bytes: foliageGlb() }], { compress: ['bc'] }],
    ['impostor', [{ file: 'room.glb', bytes: roomGlb(1), impostor: { grid: 4, tile: 16 } }], {}],
    ['impostor with variants', [{ file: 'room.glb', bytes: roomGlb(1), impostor: { grid: 4, tile: 16 } }], { compress: ['bc'] }],
    ['volume from a PNG sheet', [{ file: 'room.glb', bytes: roomGlb(0), volumes: [
      { name: 'v', file: 'v.png', width, height, depth, bytes: new Uint8Array(encodePng({ width: width * depth, height, rgba: sheet })) },
    ] }], {}],
    ['volume stored as deflate-raw', [{ file: 'room.glb', bytes: roomGlb(0), volumes: [{ name: 'v', file: 'v.r8', width, height, depth, bytes: density, codec: 'deflate-raw' }] }], {}],
    ['zlib KTX2', [{ file: 'room.glb', bytes: roomGlb(0), textureVariants: [{ image: 0, file: 'z.ktx2', bytes: encodeTestKtx2({ vkFormat: 146, width: 8, height: 8, levels: [encodeBc7(rgba, 8, 8)], scheme: 3 }) }] }], {}],
    ['Zstandard KTX2', [{ file: 'room.glb', bytes: roomGlb(0), textureVariants: [{ image: 0, file: 'z.ktx2', bytes: encodeTestKtx2({ vkFormat: 146, width: 8, height: 8, levels: [encodeBc7(rgba, 8, 8)], scheme: 2 }) }] }], {}],
  ];
  for (const [what, input, options] of cases) {
    const own = buildPack(input, options), zlib = buildPack(input, { ...options, codecs: nodeCodecs });
    await sameContent(own, zlib, what);
    if (what.startsWith('volume')) assert.deepEqual((await (await openPack(own.bytes)).volume('v')).density, density, what);
  }
});

test('no option is refused for a missing codec: each reaches the parser without codecs', () => {
  // Not a GLB: an option that needed a codec the packer lacked would be refused before the parser says so.
  const junk = new Uint8Array([1, 2, 3, 4]);
  const zstd = encodeTestKtx2({ vkFormat: 146, width: 4, height: 4, levels: [encodeBc7(new Uint8Array(4 * 4 * 4), 4, 4)], scheme: 2 });
  const options: [Partial<PackInput>, BuildOptions][] = [
    [{}, { compress: ['bc'] }],
    [{ impostor: { grid: 2, tile: 8 } }, {}],
    [{ volumes: [{ name: 'v', file: 'v.png', width: 2, height: 2, depth: 2, bytes: junk }] }, {}],
    [{ volumes: [{ name: 'v', file: 'v.r8', width: 2, height: 2, depth: 2, bytes: new Uint8Array(8), codec: 'deflate-raw' }] }, {}],
    [{ textureVariants: [{ image: 0, file: 'z.ktx2', bytes: encodeTestKtx2({ vkFormat: 146, width: 4, height: 4, levels: [new Uint8Array(16)], scheme: 3 }) }] }, {}],
    [{ textureVariants: [{ image: 0, file: 'z.ktx2', bytes: zstd }] }, {}],
    [{ textureVariants: [{ image: 0, file: 'z.ktx2', bytes: zstd }] }, { codecs: { inflate: nodeCodecs.inflate } }],
  ];
  for (const [input, opts] of options) {
    assert.throws(() => buildPack([{ file: 'x.glb', bytes: junk, ...input }], opts), (e: unknown) => e instanceof GlbError && /^x\.glb: not a GLB/.test(e.message), JSON.stringify(Object.keys({ ...input, ...opts })));
  }
});
