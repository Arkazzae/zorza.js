// A directory that names one thing many times asks the reader for the same bytes each time: it may, a few times over,
// and no more, whatever the file's size. Sharing and repeated names stay.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { crc32, encodePackHeader, PACK_FLAG_DEFLATE_TOC, PACK_VERSION, PackError } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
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
function pack(sections: { kind: string; raw: Uint8Array; claim?: number }[], body: object): Uint8Array {
  const stored = sections.map((s) => new Uint8Array(deflateRawSync(s.raw)));
  let at = 1 << 20;
  const list = sections.map((s, i) => {
    const entry = { name: 's', kind: s.kind, offset: at, length: stored[i].length, rawLength: s.claim ?? s.raw.length, codec: 'deflate-raw', crc32: crc32(stored[i]) };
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
