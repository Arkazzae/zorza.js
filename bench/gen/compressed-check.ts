// What examples/compressed-check expects, for each family of block formats it checks:
//
//   bc     the example pack (compressed-pack.ts, variants beside the images) and, for each of its two textures, every
//          level of its BC7 or BC5 variant decoded by the reference decoders (src/pack/bc-decode.ts) next to the
//          source level the packer encoded it from (src/pack/mips.ts): foliage.bin, expected.bin.
//   astc   a pack of ASTC variants given as KTX2 files, made of blocks built by hand from the specification
//   etc2   (handmade-blocks.ts), whose texels are known by construction, every block of every level its own flat
//          colour, beside images of their level 0: astc.bin, astc-expected.bin, etc2.bin, etc2-expected.bin. ASTC in
//          the 4 × 4, 8 × 8 and 12 × 10 footprints; ETC2 RGB8 (8-byte blocks), ETC2 RGBA8 and EAC RG11 (16-byte).
//
//   node tools/build.ts && node bench/gen/compressed-check.ts dist/examples/compressed-check
//
// writes them there (the build prunes dist/, so write them after it). An expectations file is a little-endian u32
// byte length, that many bytes of JSON (CheckIndex), padding to 4, then the texel data the index points into.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TextureBlockFormat } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { decodeBc5, decodeBc7 } from '../../src/pack/bc-decode.ts';
import { buildPack } from '../../src/pack/build.ts';
import { mipChain } from '../../src/pack/mips.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { FOLIAGE_SIZE, foliageGlb, foliagePacks, leafSheet, normalMap } from './compressed-pack.ts';
import { flatTexture, ktx2File, type BlockColour } from './handmade-blocks.ts';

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

/** The families the page checks, and the files each reads. */
export const CHECK_FILES = {
  bc: { pack: 'foliage.bin', expected: 'expected.bin' },
  astc: { pack: 'astc.bin', expected: 'astc-expected.bin' },
  etc2: { pack: 'etc2.bin', expected: 'etc2-expected.bin' },
} as const;
export type CheckFamily = keyof typeof CHECK_FILES;

/** Expectations as the page reads them: the index, then the texel data its ranges point into. */
function expectationsFile(textures: CheckIndex['textures'], chunks: readonly Uint8Array[]): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify({ textures } satisfies CheckIndex));
  const head = 4 + json.length + ((4 - (json.length % 4)) % 4);
  const expected = new Uint8Array(head + chunks.reduce((n, c) => n + c.length, 0));
  new DataView(expected.buffer).setUint32(0, json.length, true);
  expected.set(json, 4);
  let o = head;
  for (const chunk of chunks) {
    expected.set(chunk, o);
    o += chunk.length;
  }
  return expected;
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
  return { pack, expected: expectationsFile(textures, chunks) };
}

/** A texture of a hand-built check: its glTF slot, its format and size. */
interface HandmadeTexture {
  readonly name: string;
  readonly slot: 'baseColorTexture' | 'metallicRoughnessTexture' | 'emissiveTexture' | 'normalTexture';
  readonly format: TextureBlockFormat;
  readonly width: number;
  readonly height: number;
}

/** What each hand-built family's pack holds: both colour spaces, data and, for ETC2, a normal map in EAC RG11. */
export const HANDMADE: Readonly<Record<'astc' | 'etc2', readonly HandmadeTexture[]>> = {
  // An ASTC normal map cannot be given pre-encoded yet (src/pack/build.ts): its linear format is checked as data.
  astc: [
    { name: 'astc_colour', slot: 'baseColorTexture', format: 'astc-4x4-unorm-srgb', width: 32, height: 32 },
    { name: 'astc_data', slot: 'metallicRoughnessTexture', format: 'astc-8x8-unorm', width: 64, height: 32 },
    { name: 'astc_glow', slot: 'emissiveTexture', format: 'astc-12x10-unorm-srgb', width: 48, height: 40 },
  ],
  etc2: [
    { name: 'etc_colour', slot: 'baseColorTexture', format: 'etc2-rgb8unorm-srgb', width: 16, height: 8 },
    { name: 'etc_data', slot: 'metallicRoughnessTexture', format: 'etc2-rgba8unorm', width: 32, height: 16 },
    { name: 'etc_glow', slot: 'emissiveTexture', format: 'etc2-rgba8unorm-srgb', width: 8, height: 8 },
    { name: 'etc_normal', slot: 'normalTexture', format: 'eac-rg11unorm', width: 16, height: 16 },
  ],
};

/** The colour of block (bx, by) of level `level` of texture `t`: every block of every level its own. */
export function handmadeColour(t: number, level: number, bx: number, by: number): BlockColour {
  return {
    r: (40 * level + 23 * bx + 7 * by + 31 * t + 16) & 255, g: (70 * level + 11 * bx + 29 * by + 5 * t + 64) & 255,
    b: (110 * level + 5 * bx + 13 * by + 17 * t + 3) & 255, a: 255 - ((15 * level + 9 * bx + 3 * by + t) & 127),
  };
}

/** A one-material GLB of a unit quad sampling `images` (PNG) in their slots. */
function quadGlb(images: readonly { name: string; slot: HandmadeTexture['slot']; png: Uint8Array }[]): Uint8Array {
  const chunks: Uint8Array[] = [], bufferViews: object[] = [], accessors: object[] = [];
  let offset = 0;
  const view = (bytes: Uint8Array): number => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); offset += pad; }
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    chunks.push(bytes); offset += bytes.length;
    return bufferViews.length - 1;
  };
  const accessor = (values: number[], type: string, extra: object = {}): number => {
    const indices = type === 'SCALAR', array = indices ? new Uint16Array(values) : new Float32Array(values);
    const count = values.length / ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 } as Record<string, number>)[type];
    accessors.push({ bufferView: view(new Uint8Array(array.buffer)), componentType: indices ? 5123 : 5126, count, type, ...extra });
    return accessors.length - 1;
  };
  const material: Record<string, unknown> = { name: 'blocks', pbrMetallicRoughness: {} };
  images.forEach((im, i) => {
    if (im.slot === 'baseColorTexture' || im.slot === 'metallicRoughnessTexture') (material.pbrMetallicRoughness as Record<string, unknown>)[im.slot] = { index: i };
    else material[im.slot] = { index: i };
  });
  if (images.some((im) => im.slot === 'emissiveTexture')) material.emissiveFactor = [1, 1, 1];
  const attributes = {
    POSITION: accessor([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 'VEC3', { min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0] }),
    NORMAL: accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TANGENT: accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'),
    TEXCOORD_0: accessor([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2'),
  };
  const json = {
    asset: { version: '2.0', generator: 'Zorza.js bench/gen/compressed-check.ts', extras: { name: 'blocks' } },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'quad', mesh: 0 }],
    meshes: [{ name: 'quad', primitives: [{ attributes, indices: accessor([0, 1, 2, 0, 2, 3], 'SCALAR'), material: 0 }] }],
    materials: [material], textures: images.map((_, i) => ({ source: i })),
    images: images.map((im) => ({ name: im.name, mimeType: 'image/png', bufferView: view(im.png) })),
    accessors, bufferViews, buffers: [{ byteLength: 0 }],
  };
  const binLength = offset + ((4 - (offset % 4)) % 4);
  json.buffers[0].byteLength = binLength;
  const text = new TextEncoder().encode(JSON.stringify(json)), jsonLength = text.length + ((4 - (text.length % 4)) % 4);
  const out = new Uint8Array(12 + 8 + jsonLength + 8 + binLength), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, jsonLength, true); dv.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonLength); out.set(text, 20);
  let o = 20 + jsonLength;
  dv.setUint32(o, binLength, true); dv.setUint32(o + 4, 0x004e4942, true);
  o += 8;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/**
 * The pack and expectations of a hand-built family: each texture's variant given as a KTX2 file of flat blocks, its
 * image the level 0 those blocks decode to. Decoded levels are RGBA8, R and G alone for a normal map; the sources
 * are the image's mip chain as the packer makes it (what the engine's generated mips are held to with fallback=1).
 */
export function handmadeCheckFiles(family: 'astc' | 'etc2'): { pack: Uint8Array; expected: Uint8Array } {
  const textures = HANDMADE[family].map((t, k) => ({ ...t, ...flatTexture(t.format, t.width, t.height, (level, bx, by) => handmadeColour(k, level, bx, by)) }));
  const glb = quadGlb(textures.map((t) => ({ name: t.name, slot: t.slot, png: new Uint8Array(encodePng({ width: t.width, height: t.height, rgba: t.decoded[0] })) })));
  const result = buildPack([{
    file: `${family}.glb`, bytes: glb,
    textureVariants: textures.map((t) => ({ image: t.name, file: `${t.name}.ktx2`, bytes: ktx2File(t.format, t.width, t.height, t.levels) })),
  }], { codecs: nodeCodecs });
  if (result.warnings.length > 0) throw new Error(`compressed-check: the ${family} pack warns: ${result.warnings.join('; ')}`);
  const chunks: Uint8Array[] = [];
  let at = 0;
  const put = (bytes: Uint8Array): [number, number] => {
    chunks.push(bytes);
    at += bytes.length;
    return [at - bytes.length, bytes.length];
  };
  const index = textures.map((t) => {
    const normal = t.slot === 'normalTexture', srgb = t.format.endsWith('-srgb');
    const sources = mipChain(t.decoded[0], t.width, t.height, srgb);
    const levels = t.decoded.map((texels, i): CheckLevel => {
      const width = Math.max(1, t.width >> i), height = Math.max(1, t.height >> i);
      const decoded = normal ? Uint8Array.from({ length: width * height * 2 }, (_, j) => texels[(j >> 1) * 4 + (j & 1)]) : texels;
      return { width, height, decoded: put(decoded), source: put(sources[i].rgba) };
    });
    return { name: t.name, format: t.format, levels };
  });
  return { pack: result.bytes, expected: expectationsFile(index, chunks) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node bench/gen/compressed-check.ts <dir>');
    process.exit(2);
  }
  mkdirSync(dir, { recursive: true });
  for (const family of Object.keys(CHECK_FILES) as CheckFamily[]) {
    const { pack, expected } = family === 'bc' ? await compressedCheckFiles() : handmadeCheckFiles(family);
    const files = CHECK_FILES[family];
    writeFileSync(join(dir, files.pack), pack);
    writeFileSync(join(dir, files.expected), expected);
    console.log(`${family}: wrote ${join(dir, files.pack)} (${pack.length} B) and ${join(dir, files.expected)} (${expected.length} B)`);
  }
}
