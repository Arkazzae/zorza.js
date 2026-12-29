// A directory that names one thing many times asks the reader for the same bytes each time: it may, a few times over,
// and no more, whatever the file's size. Sharing and repeated names stay.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { crc32, encodePackHeader, MORPH_WORDS, PACK_FLAG_DEFLATE_TOC, PACK_VERSION, PackError } from '../../src/asset/pack-format.ts';
import { openPack, openPackStream } from '../../src/asset/pack-reader.ts';
import { clipSectionLayout } from '../../src/asset/pack-toc.ts';

const V = [0, 0, 0], VERTICES = 43690; // one mebibyte of vertices

const model = (meshes: number[], clips: number[] = []) =>
  ({ name: 'm', source: 'a', meshes, materials: [], clips, skeleton: -1, boundsMin: V, boundsMax: V });
const mesh = () => ({
  name: 'g', model: 0, layout: 'static', vertexStride: 24, vertexCount: VERTICES, indexFormat: 'uint16', indexCount: 0, vertices: 0, indices: 1,
  positionOffset: V, positionScale: V, uv0Offset: [0, 0], uv0Scale: [1, 1], hasUv0: false, hasUv1: false, boundsMin: V, boundsMax: V,
  skeleton: -1, submeshes: [], parts: [],
});

/** A pack of these sections with `body` as the rest of its directory, checksums right. */
function pack(sections: { kind: string; raw: Uint8Array; claim?: number; asIs?: boolean }[], body: object): Uint8Array {
  const stored = sections.map((s) => s.asIs ? s.raw : new Uint8Array(deflateRawSync(s.raw)));
  let at = 1 << 20;
  const list = sections.map((s, i) => {
    const entry = { name: 's', kind: s.kind, offset: at, length: stored[i].length, rawLength: s.claim ?? s.raw.length, codec: s.asIs ? 'raw' : 'deflate-raw', crc32: crc32(stored[i]) };
    at = Math.ceil((at + stored[i].length) / 8) * 8;
    return entry;
  });
  const toc = new TextEncoder().encode(JSON.stringify({
    format: 'zorza-pack', version: 1, generator: 'x', sections: list, meshes: [], materials: [], textures: [], skeletons: [], clips: [], nodes: [], lights: [], probes: [], ...body,
  }));
  assert.ok(32 + toc.length <= 1 << 20);
  const out = new Uint8Array(list.at(-1)!.offset + list.at(-1)!.length);
  out.set(encodePackHeader({ version: PACK_VERSION, flags: 0, tocOffset: 32, tocLength: toc.length, tocCrc32: crc32(toc) }), 0);
  out.set(toc, 32);
  list.forEach((s, i) => out.set(stored[i], s.offset));
  return out;
}

const geometry = () => [{ kind: 'vertices', raw: new Uint8Array(VERTICES * 24) }, { kind: 'indices', raw: new Uint8Array(0) }];
const asksTooMuch = (e: unknown) => e instanceof PackError && /too many times/.test(e.message);

test('a model may name a mesh again, and meshes may share sections, a few times over', async () => {
  const content = await (await openPack(pack(geometry(), { models: [model([0, 0, 1, 1])], meshes: [mesh(), mesh()] }))).content();
  assert.equal(content.meshes.length, 4);
});

test('a directory that asks for the same sections over and over is refused when it is opened', async () => {
  const repeated = pack(geometry(), { models: [model(Array(64).fill(0))], meshes: [mesh()] });
  await assert.rejects(openPack(repeated), asksTooMuch);
  const shared = pack(geometry(), { models: [model(Array.from({ length: 64 }, (_, i) => i))], meshes: Array.from({ length: 64 }, mesh) });
  await assert.rejects(openPack(shared), asksTooMuch);
});

test('thousands of meshes that name one section of placements are refused', async () => {
  const meshes = Array.from({ length: 2000 }, () => ({ ...mesh(), placements: 2 }));
  const sections = [...geometry(), { kind: 'vertices', raw: new Uint8Array(2048 * 48) }];
  await assert.rejects(openPack(pack(sections, { models: [model([])], meshes })), (e) => e instanceof PackError && /too many copies/.test(e.message));
});

test('a section nothing names does not raise the bound with a length it only claims', async () => {
  // Never inflated, so never checked: 8 bytes that say they are a gibibyte.
  const lie = { kind: 'image', raw: new Uint8Array(8), claim: 2 ** 30 };
  const file = pack([...geometry(), lie], { models: [model(Array(64).fill(0))], meshes: [mesh()] });
  await assert.rejects(openPack(file), asksTooMuch);
});

/** A pack of `n` textures that all name the one texture of a library, and that library. */
function libraryCase(n: number): { file: Uint8Array; books: Uint8Array } {
  const sampler = { addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', mipmaps: true };
  const texture = { mimeType: 'image/png', width: 4, height: 4, colorSpace: 'srgb', usages: ['baseColor'], hash: 'x' };
  const material = {
    model: 0, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false, unlit: false, baseColorFactor: [1, 1, 1, 1], metallicFactor: 0,
    roughnessFactor: 1, emissiveFactor: [0, 0, 0], emissiveStrength: 1, normalScale: 1, occlusionStrength: 1, normalTexture: null,
    emissiveTexture: null, occlusion: null, roughness: null, metallic: null, ormPacked: false,
  };
  const all = Array.from({ length: n }, (_, i) => i);
  const books = pack([{ kind: 'image', raw: new Uint8Array(1 << 12).fill(7) }], { models: [model([])], textures: [{ name: 'l', section: 0, ...texture }] });
  const file = pack([{ kind: 'vertices', raw: new Uint8Array(0) }, { kind: 'indices', raw: new Uint8Array(0) }], {
    library: { name: 'books' },
    models: [{ ...model([0]), materials: all }],
    meshes: [{ ...mesh(), vertexCount: 0, submeshes: all.map((i) => ({ material: i, firstIndex: 0, indexCount: 0, boundsMin: V, boundsMax: V })) }],
    materials: all.map((i) => ({ ...material, name: `m${i}`, baseColorTexture: { texture: i, texCoord: 0, sampler, transform: null } })),
    textures: all.map((i) => ({ name: `t${i}`, section: -1, ...texture, library: true })),
  });
  return { file, books };
}

test('textures that name one texture of a library have it read once in each content() call', async (t) => {
  const { file, books } = libraryCase(16);
  const library = await openPack(books), read = t.mock.method(library, 'section');
  const own = await openPack(file);
  const content = await own.content(undefined, { library });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(content.textures.length, 16);
  assert.ok(content.textures.every((d) => 'bytes' in d && d.bytes === (content.textures[0] as { bytes: Uint8Array }).bytes && d.bytes!.length === 1 << 12));
  // The next call reads again: nothing is kept past the call.
  await own.content(undefined, { library });
  assert.equal(read.mock.callCount(), 2);
});

test('a library texture that does not read fails the call that names it, and the next call tries again', async (t) => {
  const { file, books } = libraryCase(16);
  books[books.length - 1] ^= 1;
  const library = await openPack(books), read = t.mock.method(library, 'section');
  const own = await openPack(file);
  for (const calls of [1, 2]) {
    await assert.rejects(own.content(undefined, { library }), (e) => e instanceof PackError && /checksum mismatch/.test(e.message));
    assert.equal(read.mock.callCount(), calls);
  }
  // A rejection nobody took up would fail the run by the next turn.
  await new Promise((resume) => setImmediate(resume));
});

test('clip tracks and values that lie over one another a few times are read, over and over are not', async () => {
  const read = async (tracks: number) => {
    const floats = 256, l = clipSectionLayout(tracks, 0), raw = new Uint8Array(l.dataByteOffset + floats * 4), words = new Uint32Array(raw.buffer);
    words[0] = tracks;
    for (let t = 0; t < tracks; t++) words[l.tracks + t * 2] = floats;
    const clip = { name: 'c', model: 0, skeleton: -1, targets: [], duration: 1, encoding: 'sampled-f32', section: 0, channelCount: 0, trackCount: tracks };
    return (await openPack(pack([{ kind: 'clip', raw }], { models: [model([], [0])], clips: [clip] }))).clip(0);
  };
  assert.equal((await read(4)).trackKeyCount.length, 4);
  await assert.rejects(read(5), (e) => e instanceof PackError && /runs past the data/.test(e.message));
});

test('a small compressed directory may not ask for a text out of proportion to it', async () => {
  const json = new TextEncoder().encode(`{"format":"zorza-pack","x":"${' '.repeat(4 << 20)}"}`);
  const deflated = deflateRawSync(json, { level: 9 }), stored = new Uint8Array(4 + deflated.length);
  new DataView(stored.buffer).setUint32(0, json.length, true);
  stored.set(deflated, 4);
  const file = new Uint8Array(32 + stored.length);
  file.set(encodePackHeader({ version: PACK_VERSION, flags: PACK_FLAG_DEFLATE_TOC, tocOffset: 32, tocLength: stored.length, tocCrc32: crc32(stored) }), 0);
  file.set(stored, 32);
  await assert.rejects(openPack(file), (e) => e instanceof PackError && /TOC inflates to more than/.test(e.message));
});

// A worker has no document, as here. Raw sections decode in microtasks alone, so only a task of the line's own lets a
// message in: the abort that fetchPack sends its worker is one.
test('a pack given up by a message is left after a few sections, where there is no page', async (t) => {
  const file = pack(Array.from({ length: 64 }, () => ({ kind: 'vertices', raw: new Uint8Array(1 << 19), asIs: true })), { models: [] });
  const stop = new AbortController(), { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { stop.abort(); };
  t.after(() => port1.close());
  let decoded = 0;
  const options = { init: { signal: stop.signal }, onSection: () => { if (decoded++ === 0) port2.postMessage(0); } };
  const opened = await openPackStream(new ReadableStream({ start(c) { c.enqueue(file); c.close(); } }), options);
  await assert.rejects(opened.done, { name: 'AbortError' });
  assert.ok(decoded < 64, `${decoded} sections were decoded`);
});

const packError = (pattern: RegExp) => (e: unknown) => e instanceof PackError && pattern.test(e.message);

test('a morph mesh whose skeleton is null is refused as a pack', async () => {
  const morph = { targets: 1, attributes: 1, section: 2, scales: [1, 1, 1], weights: [0], skeleton: 0, firstWeight: 0 };
  const sections = [...geometry(), { kind: 'morph', raw: new Uint8Array(VERTICES * MORPH_WORDS[1] * 4) }];
  await assert.rejects(openPack(pack(sections, { models: [model([0])], meshes: [{ ...mesh(), morph }], skeletons: [null] })), packError(/skeleton/));
});

test('a reduced clip of no skeleton is refused as a pack', async () => {
  const clip = { name: 'c', model: 0, skeleton: -1, properties: [], duration: 1, encoding: 'reduced-q16', section: 0, channelCount: 0, trackCount: 0 };
  const file = pack([{ kind: 'clip', raw: new Uint8Array(64) }], { models: [model([], [0])], clips: [clip] });
  await assert.rejects(async () => (await openPack(file)).clip(0), packError(/reduced clip/));
});

test('a model that lists a great many materials loads', async () => {
  const material = {
    model: 0, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false, unlit: false, baseColorFactor: [1, 1, 1, 1], metallicFactor: 0,
    roughnessFactor: 1, emissiveFactor: [0, 0, 0], emissiveStrength: 1, normalScale: 1, occlusionStrength: 1, baseColorTexture: null,
    normalTexture: null, emissiveTexture: null, occlusion: null, roughness: null, metallic: null, ormPacked: false,
  };
  const file = pack(geometry(), { models: [{ ...model([]), materials: Array(200_000).fill(0) }], materials: [{ name: 'm', ...material }] });
  const content = await (await openPack(file)).content();
  assert.equal(content.models!.get('m')!.materials.length, 200_000);
});

test('a value of the wrong kind is not quoted whole', async () => {
  const file = pack(geometry(), { version: Array(400_000).fill(0) });
  await assert.rejects(openPack(file), (e) => e instanceof PackError && e.message.length < 200);
});
