// The compressed TOC (pack header flag 1): when it is used, what a reader does with a damaged or a lying one, and
// that a small pack keeps the bytes it had.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import {
  PACK_FLAG_DEFLATE_TOC, PACK_HEADER_BYTES, PACK_MAX_TOC_BYTES, PackError, crc32, decodePackHeader, encodePackHeader,
} from '../../src/asset/pack-format.ts';
import { openPack, openPackStream } from '../../src/asset/pack-reader.ts';
import { writePack } from '../../src/pack/writer.ts';
import { analyzeAsset } from '../../src/pack/analyze.ts';
import { buildPack } from '../../src/pack/build.ts';
import { inspectPack } from '../../src/pack/report.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, grid } from '../pack/fixtures.ts';

function model(name: string): { file: string; bytes: Uint8Array } {
  const g = new GltfBuilder();
  const src = grid(2);
  const mesh = g.mesh({
    primitives: [{
      attributes: { POSITION: g.accessor(src.positions, 'VEC3'), NORMAL: g.accessor(src.normals, 'VEC3'), TEXCOORD_0: g.accessor(src.uvs, 'VEC2') },
      indices: g.accessor(src.indices, 'SCALAR', { componentType: 5123 }),
    }],
  });
  g.scene([g.node({ mesh, name })]);
  return { file: `${name}.glb`, bytes: g.glb() };
}

const inputs = Array.from({ length: 24 }, (_, i) => model(`part-${i}`));
const compressed = buildPack(inputs, { codecs: nodeCodecs });
const plain = buildPack(inputs, { codecs: nodeCodecs, compressToc: false });

function chunked(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let pos = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pos >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(pos, pos + size));
      pos += size;
    },
  });
}

/** `bytes` with its stored TOC replaced by `stored` (not longer) and the header's checksums made to agree. */
function withToc(bytes: Uint8Array, stored: Uint8Array): Uint8Array {
  const header = decodePackHeader(bytes);
  assert.ok(stored.length <= header.tocLength);
  const out = bytes.slice();
  out.fill(0, PACK_HEADER_BYTES, PACK_HEADER_BYTES + header.tocLength);
  out.set(stored, PACK_HEADER_BYTES);
  out.set(encodePackHeader({ ...header, tocLength: stored.length, tocCrc32: crc32(stored) }), 0);
  return out;
}

const storedToc = (bytes: Uint8Array): Uint8Array => bytes.slice(PACK_HEADER_BYTES, PACK_HEADER_BYTES + decodePackHeader(bytes).tocLength);

/** The stored TOC with another claim of its unpacked length. */
function claiming(length: number): Uint8Array {
  const stored = storedToc(compressed.bytes);
  new DataView(stored.buffer).setUint32(0, length, true);
  return withToc(compressed.bytes, stored);
}

test('a TOC of 4 KiB or more is stored compressed, with its length in front', () => {
  const header = decodePackHeader(compressed.bytes);
  const length = compressed.stats.tocLength;
  assert.ok(length >= 4096, `the fixture's TOC is ${length} B`);
  assert.equal(header.flags, PACK_FLAG_DEFLATE_TOC);
  assert.equal(header.tocLength, compressed.stats.tocStoredLength);
  assert.ok(header.tocLength < length / 3, `${length} B of JSON stored in ${header.tocLength} B`);
  const stored = storedToc(compressed.bytes);
  assert.equal(new DataView(stored.buffer).getUint32(0, true), length);
  const json = JSON.parse(inflateRawSync(stored.subarray(4)).toString());
  assert.deepEqual(json, compressed.toc);
  assert.ok(compressed.bytes.length < plain.bytes.length);
});

test('a short TOC stays plain, and compressToc: false keeps a long one plain', () => {
  const one = buildPack([model('one')], { codecs: nodeCodecs });
  assert.ok(one.stats.tocLength < 4096);
  assert.equal(decodePackHeader(one.bytes).flags, 0);
  assert.deepEqual(one.bytes, buildPack([model('one')], { codecs: nodeCodecs, compressToc: false }).bytes);
  assert.equal(decodePackHeader(plain.bytes).flags, 0);
  assert.equal(plain.stats.tocStoredLength, plain.stats.tocLength);
});

test('compressToc takes true or false only', () => {
  assert.throws(() => buildPack(inputs, { compressToc: 1 as unknown as boolean }), /compressToc 1 is not true or false/);
});

test('both reader modes give the sections and TOC of the plain pack', async () => {
  const want = await openPack(plain.bytes);
  const sections = await Promise.all(want.toc.sections.map((_, i) => want.section(i)));
  const opened = [await openPack(compressed.bytes)];
  for (const size of [1, 7, 997, compressed.bytes.length]) opened.push(await openPackStream(chunked(compressed.bytes, size)));
  for (const pack of opened) {
    assert.equal(pack.byteLength, compressed.bytes.length);
    assert.deepEqual(pack.toc.models, want.toc.models);
    assert.deepEqual(pack.toc.meshes, want.toc.meshes);
    for (let i = 0; i < sections.length; i++) assert.deepEqual(await pack.section(i), sections[i], `section ${i}`);
    await pack.done;
  }
});

test('a damaged or lying compressed TOC is refused in both modes', async () => {
  const length = compressed.stats.tocLength;
  const damaged = compressed.bytes.slice();
  damaged[PACK_HEADER_BYTES + 20] ^= 0xff;
  const stored = storedToc(compressed.bytes);
  const garbled = stored.slice();
  garbled.fill(0xff, 4);
  const cases: [string, Uint8Array, RegExp][] = [
    ['a flipped byte', damaged, /TOC checksum mismatch/],
    ['not deflate', withToc(compressed.bytes, garbled), /TOC is not valid deflate-raw/],
    ['cut deflate', withToc(compressed.bytes, stored.slice(0, stored.length - 20)), /TOC (is not valid deflate-raw|inflates to)/],
    ['claims less', claiming(length - 1), new RegExp(`TOC inflates to more than ${length - 1} bytes`)],
    ['claims more', claiming(length + 1), new RegExp(`TOC inflates to ${length} bytes, expected ${length + 1}`)],
    ['claims nothing', claiming(0), /TOC inflates to more than 0 bytes/],
    ['claims past the limit', claiming(0xffffffff), new RegExp(`TOC inflates to ${length} bytes, expected \\d+`)],
    ['too short for a length', withToc(compressed.bytes, stored.slice(0, 3)), /TOC (is not valid deflate-raw|inflates to)/],
  ];
  for (const [label, bytes, message] of cases) {
    const refused = (error: unknown): boolean => error instanceof PackError && message.test(error.message);
    await assert.rejects(openPack(bytes), refused, label);
    await assert.rejects(openPackStream(chunked(bytes, 13)), refused, label);
  }
});

test('inspect and analyze name both sizes', async () => {
  const { tocLength, tocStoredLength } = compressed.stats;
  const report = await inspectPack(compressed.bytes, 'parts.bin');
  assert.match(report, new RegExp(`${tocStoredLength} B compressed \\(${tocLength} B JSON\\)`));
  const analysis = await analyzeAsset(compressed.bytes, { file: 'parts.bin' });
  assert.ok(analysis.notes.some((n) => n.includes(`${tocStoredLength} bytes in the file, ${tocLength} bytes of JSON`)));
});

test('a directory that shrinks further than a reader inflates is stored plain, and opens', async () => {
  const written = writePack([], {
    format: 'zorza-pack', version: 1, generator: 'x'.repeat(4 << 20),
    models: [], meshes: [], materials: [], textures: [], skeletons: [], clips: [], nodes: [], lights: [], probes: [],
  }, nodeCodecs);
  assert.equal(decodePackHeader(written.bytes).flags & PACK_FLAG_DEFLATE_TOC, 0);
  assert.equal((await openPack(written.bytes)).toc.generator.length, 4 << 20);
});
