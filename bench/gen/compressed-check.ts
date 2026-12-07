// What examples/compressed-check expects: the example pack (compressed-pack.ts, variants beside the images) and, for
// each of its two textures, every level of its block-compressed variant decoded by the reference decoders
// (tools/pack/bc-decode.ts) next to the source level the packer encoded it from (tools/pack/mips.ts).
//
//   node tools/build.ts && node bench/gen/compressed-check.ts dist/examples/compressed-check
//
// writes foliage.bin and expected.bin there (the build prunes dist/, so write them after it). expected.bin is a
// little-endian u32 byte length, that many bytes of JSON (CheckIndex), padding to 4, then the texel data the index
// points into.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPack } from '../../src/asset/pack-reader.ts';
import { decodeBc5, decodeBc7 } from '../../tools/pack/bc-decode.ts';
import { mipChain } from '../../tools/pack/mips.ts';
import { FOLIAGE_SIZE, foliageGlb, foliagePacks, leafSheet, normalMap } from './compressed-pack.ts';

/** One level of a texture: byte ranges into the data after the index. */
export interface CheckLevel {
  readonly width: number;
  readonly height: number;
  /** The variant's blocks as the reference decoder reads them: RGBA8 for BC7, R and G rounded to 8 bits for BC5. */
  readonly decoded: readonly [offset: number, length: number];
  /** The RGBA8 source level the packer encoded. */
  readonly source: readonly [offset: number, length: number];
}

export interface CheckIndex {
  readonly textures: readonly { readonly name: string; readonly format: string; readonly levels: readonly CheckLevel[] }[];
}

/** The pack and the expected texels of its variants. */
export async function compressedCheckFiles(): Promise<{ pack: Uint8Array; expected: Uint8Array }> {
  const pack = foliagePacks(foliageGlb()).fallback.bytes;
  const content = await (await openPack(pack)).content(['foliage'], { compression: { bc: true } });
  const sources: Record<string, { rgba: Uint8Array; srgb: boolean }> = {
    leaf_sheet: { rgba: leafSheet(), srgb: true },
    bark_normal: { rgba: normalMap(), srgb: false },
  };
  const chunks: Uint8Array[] = [];
  let at = 0;
  const put = (bytes: Uint8Array): [number, number] => {
    const range: [number, number] = [at, bytes.length];
    chunks.push(bytes);
    at += bytes.length;
    return range;
  };
  const textures = content.textures.map((t) => {
    const c = t.compressed;
    const source = sources[t.name ?? ''];
    if (c === undefined || source === undefined) throw new Error(`compressed-check: texture ${t.name} did not load as a variant of a known source`);
    const chain = mipChain(source.rgba, FOLIAGE_SIZE, FOLIAGE_SIZE, source.srgb);
    const levels = c.levels.map((blocks, i): CheckLevel => {
      const width = Math.max(1, c.width >> i), height = Math.max(1, c.height >> i);
      const decoded = c.format === 'bc5-rg-unorm'
        ? Uint8Array.from(decodeBc5(blocks, width, height), (v) => Math.round(v))
        : decodeBc7(blocks, width, height);
      return { width, height, decoded: put(decoded), source: put(chain[i].rgba) };
    });
    return { name: t.name!, format: c.format, levels };
  });
  const index: CheckIndex = { textures };
  const json = new TextEncoder().encode(JSON.stringify(index));
  const head = 4 + json.length + ((4 - (json.length % 4)) % 4);
  const expected = new Uint8Array(head + at);
  new DataView(expected.buffer).setUint32(0, json.length, true);
  expected.set(json, 4);
  let o = head;
  for (const chunk of chunks) {
    expected.set(chunk, o);
    o += chunk.length;
  }
  return { pack, expected };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node bench/gen/compressed-check.ts <dir>');
    process.exit(2);
  }
  mkdirSync(dir, { recursive: true });
  const { pack, expected } = await compressedCheckFiles();
  writeFileSync(join(dir, 'foliage.bin'), pack);
  writeFileSync(join(dir, 'expected.bin'), expected);
  console.log(`wrote ${join(dir, 'foliage.bin')} (${pack.length} B) and ${join(dir, 'expected.bin')} (${expected.length} B)`);
}
