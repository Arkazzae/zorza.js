// The pack examples/fetch-pack-check reads: 200 models, each a flat grid of 625 vertices with noise in its bytes, so that
// inflating it takes work. A file the server hands out, because the page's CSP refuses a blob: address.
//
//   node tools/build.ts && node bench/gen/fetch-pack-check.ts dist/examples/fetch-pack-check
//
// writes level.bin there (the build prunes dist/, so write it after it).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { writePack } from '../../src/pack/writer.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

export const FETCH_PACK_MESHES = 200;

/** A .glb of one flat grid of 24 × 24 quads: positions and indices only. */
function gridGlb(): Uint8Array {
  const side = 25, positions = new Float32Array(side * side * 3), indices = new Uint16Array(24 * 24 * 6);
  for (let v = 0; v < side * side; v++) positions.set([(v % side) / 24, 0, Math.floor(v / side) / 24], v * 3);
  for (let y = 0, at = 0; y < 24; y++) {
    for (let x = 0; x < 24; x++, at += 6) {
      const a = y * side + x;
      indices.set([a, a + side, a + 1, a + 1, a + side, a + side + 1], at);
    }
  }
  const length = positions.byteLength + indices.byteLength;
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: side * side, type: 'VEC3', min: [0, 0, 0], max: [1, 0, 1] },
      { bufferView: 1, componentType: 5123, count: indices.length, type: 'SCALAR' },
    ],
    bufferViews: [{ buffer: 0, byteLength: positions.byteLength }, { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength }],
    buffers: [{ byteLength: length }],
  }));
  const jsonLength = Math.ceil(json.length / 4) * 4, total = 12 + 8 + jsonLength + 8 + length;
  const out = new Uint8Array(total), view = new DataView(out.buffer);
  [0x46546c67, 2, total, jsonLength, 0x4e4f534a].forEach((word, i) => view.setUint32(i * 4, word, true));
  out.fill(32, 20, 20 + jsonLength);
  out.set(json, 20);
  view.setUint32(20 + jsonLength, length, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  out.set(new Uint8Array(positions.buffer), 28 + jsonLength);
  out.set(new Uint8Array(indices.buffer), 28 + jsonLength + positions.byteLength);
  return out;
}

export async function fetchPackCheckPack(): Promise<Uint8Array> {
  const one = buildPack([{ file: 'static.glb', bytes: gridGlb() }], { codecs: nodeCodecs });
  const pack = await openPack(one.bytes);
  const raw = await Promise.all(one.toc.sections.map((_, i) => pack.section(i)));
  const inputs: Parameters<typeof writePack>[0] = [], models = [], meshes = [];
  let seed = 1;
  for (let k = 0; k < FETCH_PACK_MESHES; k++) {
    const name = `static-${k}`, at = inputs.length;
    one.toc.sections.forEach((s, i) => {
      const bytes = raw[i].slice();
      // Every fourth byte: the low bytes of the quantised values, about as compressible as a real level's.
      if (s.kind === 'vertices') for (let b = 0; b < bytes.length; b += 4) bytes[b] = (seed = (Math.imul(seed, 48271) >>> 0) % 2147483647) & 255;
      inputs.push({ name: `${name}/${i}`, kind: s.kind, bytes, compressible: true });
    });
    const mesh = structuredClone(one.toc.meshes[0]);
    mesh.name = name;
    mesh.vertices += at;
    mesh.indices += at;
    meshes.push(mesh);
    models.push({ ...structuredClone(one.toc.models[0]), name, meshes: [k] });
  }
  return writePack(inputs, { ...one.toc, models, meshes }, nodeCodecs).bytes;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = process.argv[2] ?? 'dist/examples/fetch-pack-check';
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'level.bin'), await fetchPackCheckPack());
}
