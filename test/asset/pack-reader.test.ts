import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PACK_VERSION, alignUp, crc32, encodePackHeader } from '../../src/asset/pack-format.ts';
import type { PackToc } from '../../src/asset/pack-format.ts';
import { openPack, openPackStream, placeModel } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, fakePng, grid, mulberry32 } from '../pack/fixtures.ts';

function model(name: string, n: number, imageSalt: number, imageBytes = 0): { file: string; bytes: Uint8Array } {
  const g = new GltfBuilder();
  const src = grid(n);
  const img = new Uint8Array(Math.max(imageBytes, 64));
  img.set(fakePng(128, 128, imageSalt));
  const tex = g.texture(g.image(img, 'image/png', `${name}-albedo`));
  const mat = g.material({ name: `${name}-mat`, pbrMetallicRoughness: { baseColorTexture: { index: tex }, roughnessFactor: 0.5 } });
  const mesh = g.mesh({
    primitives: [{
      attributes: { POSITION: g.accessor(src.positions, 'VEC3'), NORMAL: g.accessor(src.normals, 'VEC3'), TEXCOORD_0: g.accessor(src.uvs, 'VEC2') },
      indices: g.accessor(src.indices, 'SCALAR', { componentType: 5123 }),
      material: mat,
    }],
  });
  g.scene([g.node({ mesh, name })]);
  return { file: `${name}.glb`, bytes: g.glb() };
}

let cached: Uint8Array | null = null;
function samplePack(): Uint8Array {
  // Two models; one image large enough to sort last; enough geometry for several deflated sections.
  cached ??= buildPack([model('crate', 12, 1, 300_000), model('mug', 6, 2)], { codecs: nodeCodecs }).bytes;
  return cached;
}

async function allSections(pack: Awaited<ReturnType<typeof openPack>>): Promise<Uint8Array[]> {
  return Promise.all(pack.toc.sections.map((_, i) => pack.section(i)));
}

/** A stream that hands out `bytes` in chunks whose sizes come from `size(i)`. */
function chunked(bytes: Uint8Array, size: (i: number) => number): ReadableStream<Uint8Array> {
  let pos = 0;
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pos >= bytes.length) {
        controller.close();
        return;
      }
      const n = Math.max(1, size(i++));
      // Copy, so the reader never relies on chunks sharing one buffer.
      controller.enqueue(bytes.slice(pos, pos + n));
      pos += n;
    },
  });
}

/** A stream split at the given absolute positions. */
function splitAt(bytes: Uint8Array, cuts: number[]): ReadableStream<Uint8Array> {
  const points = [...new Set([0, ...cuts.filter((c) => c > 0 && c < bytes.length), bytes.length])].sort((a, b) => a - b);
  const sizes = points.slice(1).map((p, k) => p - points[k]);
  return chunked(bytes, (i) => sizes[i] ?? bytes.length);
}

test('buffer mode returns the renderer descriptors with exact GPU bytes', async () => {
  const bytes = samplePack();
  const pack = await openPack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  assert.equal(pack.byteLength, bytes.length);
  assert.deepEqual(pack.toc.models.map((m) => m.name), ['crate', 'mug']);
  const mesh = await pack.mesh('crate');
  assert.deepEqual(Object.keys(mesh).sort(), ['aabbMax', 'aabbMin', 'indexFormat', 'indices', 'indicesChecked', 'layout', 'name', 'submeshes', 'uvMax', 'uvMin', 'vertexCount', 'vertices']);
  assert.equal(mesh.indicesChecked, true, 'verify mode checked every index, so the renderer need not');
  const unverified = await (await openPack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, { verify: false })).mesh('crate');
  assert.equal(unverified.indicesChecked, undefined);
  assert.equal(mesh.vertices.length, mesh.vertexCount * 24);
  assert.equal(mesh.indices.length % 4, 0, 'index bytes are padded for writeBuffer');
  assert.equal(mesh.indexFormat, 'uint16');
  assert.deepEqual(Array.from(mesh.aabbMin), [-0.5, 0, -0.5]);
  assert.deepEqual(Array.from(mesh.aabbMax), [0.5, 0, 0.5]);
  assert.deepEqual([...Array.from(mesh.uvMin), ...Array.from(mesh.uvMax)], [0, 0, 1, 1]);
  assert.equal(mesh.submeshes[0].indexCount, 12 * 12 * 6);

  // A Uint8Array view at an odd offset still works (copied to keep sections aligned).
  const odd = new Uint8Array(bytes.length + 3);
  odd.set(bytes, 3);
  const again = await openPack(odd.subarray(3));
  assert.deepEqual(await allSections(again), await allSections(pack));

  // Subset content: indices are local to the returned arrays.
  const content = await pack.content(['mug']);
  assert.equal(content.meshes.length, 1);
  assert.equal(content.materials.length, 1);
  assert.equal(content.materials[0].name, 'mug-mat');
  assert.equal(content.meshes[0].submeshes[0].material, 0);
  assert.equal(content.textures.length, 1);
  assert.equal(content.textures[content.materials[0].colorTexture as number].name, 'mug-albedo');
  const placed = placeModel(content, 'mug', [1, 2, 3]);
  assert.deepEqual(placed.map((p) => p.mesh), [0]);
  await assert.rejects(pack.content(['nope']), /no model 'nope'/);
});

test('stream mode decodes the same sections for any chunking', async () => {
  const bytes = samplePack();
  const expected = await allSections(await openPack(bytes));
  const ref = await openPack(bytes);
  const toc = ref.toc;
  const tocEnd = 32 + ref.header.tocLength;
  const rand = mulberry32(13);
  const patterns: [string, () => ReadableStream<Uint8Array>][] = [
    ...[1, 2, 3, 5, 7, 8, 13, 31, 32, 33, 4096].map((n) => [`chunks of ${n}`, () => chunked(bytes, () => n)] as [string, () => ReadableStream<Uint8Array>]),
    ['random sizes', () => chunked(bytes, () => 1 + Math.floor(rand() * 5000))],
    ['whole file at once', () => chunked(bytes, () => bytes.length)],
    ['cut inside header, TOC and every section', () => splitAt(bytes, [
      5, 16, 31, 33, 32 + Math.floor(ref.header.tocLength / 2), tocEnd - 1, tocEnd, tocEnd + 1,
      ...toc.sections.flatMap((s) => [s.offset - 1, s.offset, s.offset + 1, s.offset + Math.floor(s.length / 2), s.offset + s.length - 1]),
    ])],
  ];
  for (const [label, make] of patterns) {
    const seen: number[] = [];
    const pack = await openPackStream(make(), { onSection: (i) => seen.push(i) });
    const got = await allSections(pack);
    await pack.done;
    assert.equal(got.length, expected.length, label);
    for (let i = 0; i < got.length; i++) assert.deepEqual(got[i], expected[i], `${label}: section ${i}`);
    assert.deepEqual(seen.sort((a, b) => a - b), toc.sections.map((_, i) => i), `${label}: every section delivered once`);
    const content = await pack.content();
    assert.equal(content.meshes.length, 2, label);
  }
});

test('stream mode hands out each section as soon as its bytes have arrived', async () => {
  const bytes = samplePack();
  const toc = (await openPack(bytes)).toc;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const progress: number[] = [];
  const opening = openPackStream(stream, { onProgress: (loaded, total) => progress.push(loaded / total) });
  const first = toc.sections[0];
  controller.enqueue(bytes.slice(0, first.offset + first.length));
  const pack = await opening;
  const s0 = await pack.section(0);
  assert.equal(s0.length, first.rawLength);
  let lastReady = false;
  void pack.section(toc.sections.length - 1).then(() => (lastReady = true));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lastReady, false, 'later sections wait for their bytes');
  controller.enqueue(bytes.slice(first.offset + first.length));
  controller.close();
  await pack.done;
  assert.equal(lastReady, true);
  assert.equal(progress[progress.length - 1], 1);
  // Released sections drop their bytes.
  pack.release([0]);
  await assert.rejects(pack.section(0), /was released/);
});

test('release rejects every pending read of the section while the stream keeps decoding', async () => {
  const bytes = samplePack(), ref = await openPack(bytes);
  const cut = ref.toc.sections[0].offset;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const seen: number[] = [];
  const opening = openPackStream(stream, { onSection: (i) => seen.push(i) });
  controller.enqueue(bytes.subarray(0, cut));
  const pack = await opening;
  const waiting = [pack.section(0), pack.section(0)];
  pack.release([0, 0]);
  for (const read of waiting) await assert.rejects(read, { name: 'PackError', message: /was released/ });
  controller.enqueue(bytes.subarray(cut));
  controller.close();
  await pack.done;
  assert.deepEqual(seen, ref.toc.sections.map((_, i) => i));
  await assert.rejects(pack.section(0), /was released/);
  assert.deepEqual(await pack.section(1), await ref.section(1));
});

test('stream mode reports truncation, trailing data, corruption and stream errors', async () => {
  const bytes = samplePack();
  const toc = (await openPack(bytes)).toc;
  const last = toc.sections.length - 1;

  const cut = await openPackStream(chunked(bytes.subarray(0, bytes.length - 10), () => 999));
  await cut.section(0);
  await assert.rejects(cut.section(last), new RegExp(`stream ended after ${bytes.length - 10} of ${bytes.length} bytes; section '${toc.sections[last].name}'`));
  await assert.rejects(cut.done, /stream ended/);

  await assert.rejects(openPackStream(chunked(bytes.subarray(0, 40), () => 7)), /before the header and TOC were complete/);
  await assert.rejects(openPackStream(chunked(bytes.subarray(0, 20), () => 7)), /before the header and TOC were complete/);

  const extra = new Uint8Array(bytes.length + 5);
  extra.set(bytes);
  const trailing = await openPackStream(chunked(extra, () => 1000));
  await assert.rejects(trailing.done, /past the end of the pack/);

  const corrupt = bytes.slice();
  corrupt[toc.sections[1].offset + 3] ^= 0xff;
  const bad = await openPackStream(chunked(corrupt, () => 500));
  await assert.rejects(bad.section(1), new RegExp(`section '${toc.sections[1].name}' checksum mismatch`));
  assert.ok((await bad.section(0)).length > 0, 'other sections are unaffected');
  await assert.rejects(bad.done, /checksum mismatch/);

  const header = bytes.slice();
  header[9] ^= 1;
  await assert.rejects(openPackStream(chunked(header, () => 3)), /header checksum mismatch/);
  const tocFlip = bytes.slice();
  tocFlip[40] ^= 1;
  await assert.rejects(openPackStream(chunked(tocFlip, () => 64)), /TOC checksum mismatch/);

  let n = 0;
  const failing = new ReadableStream<Uint8Array>({
    pull(c) {
      if (n === 0) c.enqueue(bytes.slice(0, toc.sections[0].offset + 4));
      else c.error(new Error('network gone'));
      n++;
    },
  });
  const p = await openPackStream(failing);
  await assert.rejects(p.section(0), /network gone/);
  await assert.rejects(p.done, /network gone/);
});

test('buffer mode detects header, TOC and section corruption and wrong file lengths', async () => {
  const bytes = samplePack();
  const flip = (at: number) => {
    const b = bytes.slice();
    b[at] ^= 0x10;
    return b;
  };
  await assert.rejects(openPack(flip(2)), /not a Zorza pack/);
  await assert.rejects(openPack(flip(20)), /header checksum mismatch/);
  await assert.rejects(openPack(flip(36)), /TOC checksum mismatch/);
  await assert.rejects(openPack(bytes.subarray(0, bytes.length - 1)), /truncated/);
  const longer = new Uint8Array(bytes.length + 8);
  longer.set(bytes);
  await assert.rejects(openPack(longer), /trailing data/);
  const toc = (await openPack(bytes)).toc;
  const s = toc.sections[0];
  const pack = await openPack(flip(s.offset + 1));
  await assert.rejects(pack.section(0), /checksum mismatch \(corrupt data\)/);
  await assert.rejects(pack.mesh(0), /checksum mismatch/);
});

test('buffer and stream readers give the repack command for another format version', async () => {
  const bytes = samplePack().slice();
  const version = PACK_VERSION + 1;
  const { header } = await openPack(bytes);
  bytes.set(encodePackHeader({ ...header, version }));
  const message = new RegExp(`unsupported format version ${version} \\(this reader supports ${PACK_VERSION}\\).*npx zorzajs pack`);
  const error = { name: 'PackError', message };
  await assert.rejects(openPack(bytes), error);
  await assert.rejects(openPackStream(chunked(bytes, () => 11)), error);
});

/** Rewrites a pack with a mutated TOC (valid checksums), keeping every section's bytes. */
function withToc(bytes: Uint8Array, mutate: (toc: PackToc) => void): Uint8Array {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tocLength = dv.getUint32(16, true);
  const toc: PackToc = JSON.parse(new TextDecoder().decode(bytes.subarray(32, 32 + tocLength)));
  const payloads = toc.sections.map((s) => bytes.subarray(s.offset, s.offset + s.length));
  let pos = alignUp(32 + JSON.stringify(toc).length + 512, 8);
  for (const s of toc.sections) {
    s.offset = pos;
    pos = alignUp(pos + s.length, 8);
  }
  const end = toc.sections.length ? toc.sections[toc.sections.length - 1].offset + toc.sections[toc.sections.length - 1].length : pos;
  const layout = toc.sections.map((s) => s.offset);
  mutate(toc);
  const json = new TextEncoder().encode(JSON.stringify(toc));
  assert.ok(32 + json.length <= layout[0]);
  const out = new Uint8Array(end);
  out.set(encodePackHeader({ version: 1, tocOffset: 32, tocLength: json.length, flags: 0, tocCrc32: crc32(json) }), 0);
  out.set(json, 32);
  payloads.forEach((p, i) => out.set(p, layout[i]));
  return out;
}

test('TOC structure errors are reported with the offending field', async () => {
  const bytes = samplePack();
  await openPack(withToc(bytes, () => {})); // the rewrite itself is valid
  const cases: [string, (t: PackToc) => void, RegExp][] = [
    ['mesh section index', (t) => (t.meshes[0].vertices = 99), /TOC meshes\[0\]\.vertices: expected an integer in \[0, \d+\], got 99/],
    ['mesh section kind', (t) => (t.meshes[0].vertices = t.meshes[0].indices), /meshes\[0\]\.vertices: section \d+ is 'indices', expected 'vertices'/],
    ['vertex count', (t) => (t.meshes[0].vertexCount += 1), /meshes\[0\]\.vertices: section holds \d+ bytes, expected/],
    ['submesh range', (t) => (t.meshes[0].submeshes[0].indexCount += 3), /meshes\[0\]\.submeshes\[0\]\.indexCount/],
    ['material ref', (t) => (t.meshes[0].submeshes[0].material = 7), /submeshes\[0\]\.material/],
    ['misaligned section', (t) => (t.sections[1].offset += 4), /sections\[1\]: section '.*' offset \d+ is not 8-aligned/],
    ['overlapping section', (t) => (t.sections[1].offset = t.sections[0].offset), /overlaps the TOC or the previous section/],
    ['raw length', (t) => { const s = t.sections.find((x) => x.codec === 'raw') as PackToc['sections'][number]; s.rawLength += 1; }, /raw section .* has length/],
    ['codec', (t) => ((t.sections[0] as { codec: string }).codec = 'zstd'), /sections\[0\]\.codec: expected one of raw, deflate-raw/],
    ['format', (t) => ((t as { format: string }).format = 'other'), /TOC format/],
    ['texture usage', (t) => ((t.textures[0].usages as string[])[0] = 'albedo'), /textures\[0\]\.usages\[0\]/],
  ];
  for (const [label, mutate, pattern] of cases) {
    await assert.rejects(openPack(withToc(bytes, mutate)), pattern, label);
  }
  // A section past the end of the file is a length error in buffer mode and a truncation in stream mode.
  const past = withToc(bytes, (t) => {
    const s = t.sections[t.sections.length - 1];
    s.length += 8;
    s.rawLength += 8;
  });
  await assert.rejects(openPack(past), /truncated/);
});

test('stream mode reserves no memory for bytes a section claims and the stream has not sent', async () => {
  const claim = 512 << 20;
  const bytes = withToc(samplePack(), (t) => {
    const last = t.sections[t.sections.length - 1];
    last.length = last.rawLength = claim;
    last.codec = 'raw';
  });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const before = process.memoryUsage().arrayBuffers;
  const opening = openPackStream(new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) }), { verify: false });
  controller.enqueue(bytes.slice());
  const pack = await opening;
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(process.memoryUsage().arrayBuffers - before < 64 << 20, 'the claim alone reserved the section');
  controller.close();
  await assert.rejects(pack.done, /stream ended after/);
});

test('stream mode joins a section longer than it reserves at once from its parts', async () => {
  const bytes = buildPack([model('slab', 4, 3, 20 << 20)], { codecs: nodeCodecs }).bytes;
  const whole = await openPack(bytes);
  assert.ok(whole.toc.sections.some((s) => s.length > 16 << 20), 'a section above the reserve');
  const pack = await openPackStream(chunked(bytes, () => 1 << 20));
  const [got, expected] = await Promise.all([allSections(pack), allSections(whole)]);
  await pack.done;
  for (let i = 0; i < got.length; i++) assert.ok(Buffer.from(got[i]).equals(expected[i]), `section ${i}`);
});

test('content() of many models reads each name a fixed number of times, not once per other model', async () => {
  const pack = await openPack(samplePack());
  const base = pack.toc.models[0], count = 400;
  let reads = 0;
  const models = Array.from({ length: count }, (_, i) => Object.defineProperty({ ...base }, 'name', { get: () => (reads++, `m${i}`), enumerable: true }));
  const toc = pack.toc as { models: unknown[] };
  toc.models = models;
  const names = Array.from({ length: count }, (_, i) => `m${i}`);
  await pack.content(names);
  assert.ok(reads < 6 * count, `${reads} name reads for ${count} models`);
  assert.equal(pack.modelIndex('m7'), 7);
  assert.throws(() => pack.modelIndex('nothing'), /no model 'nothing'/);
});
