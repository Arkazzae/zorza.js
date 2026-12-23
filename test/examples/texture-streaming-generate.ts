// Writes the packs of examples/texture-streaming-experiment: a corridor of panels, each with a texture of its own.
//
//   node test/examples/texture-streaming-generate.ts --out <dir> [--count 48] [--size 1024]
//
// corridor.bin holds BC7 variants only, its sections stored raw so that a level can be read by range;
// corridor-deflated.bin the same with its sections deflated, as the CLI writes a pack; corridor-images.bin the PNG
// images only; and checksums.json a CRC-32 per level of each variant section, which the pack format lacks.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { crc32, decodePackHeader, tocEndOf } from '../../src/asset/pack-codec.ts';
import { parsePackToc } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { panelPixels, panelQuad } from '../../examples/texture-streaming-experiment/corridor.ts';

export function corridorGlb(pngs: readonly Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const bufferViews: object[] = [], accessors: object[] = [];
  let length = 0;
  const view = (bytes: Uint8Array): number => {
    bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length });
    const padded = new Uint8Array((bytes.length + 3) & ~3);
    padded.set(bytes);
    parts.push(padded);
    length += padded.length;
    return bufferViews.length - 1;
  };
  const accessor = (data: Float32Array | Uint16Array, type: string, count: number, bounds?: object): number => {
    accessors.push({ bufferView: view(new Uint8Array(data.buffer)), componentType: data instanceof Float32Array ? 5126 : 5123, count, type, ...bounds });
    return accessors.length - 1;
  };
  const primitives = pngs.map((_, i) => {
    const q = panelQuad(i);
    const xyz = [0, 1, 2].map((k) => q.positions.filter((_v, at) => at % 3 === k));
    return {
      attributes: {
        POSITION: accessor(new Float32Array(q.positions), 'VEC3', 4, { min: xyz.map((a) => Math.min(...a)), max: xyz.map((a) => Math.max(...a)) }),
        NORMAL: accessor(new Float32Array(q.normals), 'VEC3', 4),
        TEXCOORD_0: accessor(new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]), 'VEC2', 4),
      },
      indices: accessor(new Uint16Array([0, 1, 2, 0, 2, 3]), 'SCALAR', 6),
      material: i,
    };
  });
  const images = pngs.map((png, i) => ({ name: `panel-${i}`, mimeType: 'image/png', bufferView: view(png) }));
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'corridor', mesh: 0 }], meshes: [{ primitives }],
    materials: pngs.map((_, i) => ({ name: `panel-${i}`, pbrMetallicRoughness: { baseColorTexture: { index: i }, metallicFactor: 0, roughnessFactor: 0.9 } })),
    textures: pngs.map((_, i) => ({ source: i })), images, accessors, bufferViews, buffers: [{ byteLength: length }],
  };
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonBytes = new Uint8Array((text.length + 3) & ~3).fill(0x20);
  jsonBytes.set(text);
  const glb = new Uint8Array(12 + 8 + jsonBytes.length + 8 + length);
  const header = new DataView(glb.buffer);
  header.setUint32(0, 0x46546c67, true); header.setUint32(4, 2, true); header.setUint32(8, glb.length, true);
  header.setUint32(12, jsonBytes.length, true); header.setUint32(16, 0x4e4f534a, true);
  glb.set(jsonBytes, 20);
  let at = 20 + jsonBytes.length;
  header.setUint32(at, length, true); header.setUint32(at + 4, 0x004e4942, true);
  at += 8;
  for (const p of parts) { glb.set(p, at); at += p.length; }
  return glb;
}

/** The CRC-32 of every level of every variant section, by section index. */
export function levelChecksums(pack: Uint8Array): Record<number, number[]> {
  const header = decodePackHeader(pack);
  const end = tocEndOf(header);
  const toc = parsePackToc(pack.subarray(header.tocOffset, end), end);
  const out: Record<number, number[]> = {};
  for (const texture of toc.textures) {
    for (const v of texture.variants ?? []) {
      const s = toc.sections[v.section];
      out[v.section] = v.levels.map((l) => crc32(pack.subarray(s.offset + l.offset, s.offset + l.offset + l.length)));
    }
  }
  return out;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, count: { type: 'string', default: '48' }, size: { type: 'string', default: '1024' } } });
  if (values.out === undefined) throw new Error('--out <dir> is required');
  mkdirSync(values.out, { recursive: true });
  const count = Number(values.count), size = Number(values.size);
  const pngs = Array.from({ length: count }, (_, i) => encodeRgbaPng(size, size, panelPixels(i, size), nodeCodecs.deflateRaw!));
  const glb = corridorGlb(pngs);
  const input = [{ name: 'corridor', file: 'corridor.glb', bytes: glb }];
  // Forty-eight 1024 × 1024 images are past the packer's default budget for one file.
  const budget = { bytes: 2 ** 34 };
  // A section is deflated whole, which leaves no way into its middle by range, so the streamed pack stores them raw:
  // a codec that saves nothing is never kept (writer.ts). corridor-deflated.bin is the pack as the CLI would write it.
  const raw = { ...nodeCodecs, deflateRaw: (bytes: Uint8Array) => bytes };
  const bc = { compress: ['bc' as const], imageFallback: false, budget };
  const blocks = buildPack(input, { ...bc, codecs: raw }).bytes;
  const deflated = buildPack(input, { ...bc, codecs: nodeCodecs }).bytes;
  const images = buildPack(input, { codecs: nodeCodecs, budget }).bytes;
  writeFileSync(join(values.out, 'corridor.bin'), blocks);
  writeFileSync(join(values.out, 'corridor-deflated.bin'), deflated);
  writeFileSync(join(values.out, 'corridor-images.bin'), images);
  writeFileSync(join(values.out, 'checksums.json'), JSON.stringify(levelChecksums(blocks)));
  console.log(JSON.stringify({ count, size, blockPackBytes: blocks.length, deflatedPackBytes: deflated.length, imagePackBytes: images.length }));
}
