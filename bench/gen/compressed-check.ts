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
// and, for ASTC and ETC2, what judges our own decoders and encoders on the device (examples/compressed-check/judge.ts):
//
//   vectors  every block of the decoders' test vectors (test/pack/etc2-vectors.ts, test/pack/astc-vectors.ts), in a
//            texture of its format and footprint per format, beside the texels src/pack/etc2-decode.ts and
//            src/pack/astc-decode.ts give for them: astc-vectors.bin, etc2-vectors.bin (VectorIndex). ETC2 RGB8 and
//            RGBA8 in both colour spaces and EAC RG11; ASTC in every footprint the vectors use, sRGB and linear.
//   encoded  the example pack's leaf sheet and normal map packed by our encoders (BuildOptions.compress 'astc' with 4 × 4
//            and 8 × 8 blocks, 'etc2'), and every level of each variant as our decoder reads it, beside the source level
//            it was encoded from (EncodedIndex): astc-encoded-4x4.bin, astc-encoded-8x8.bin, etc2-encoded.bin and their
//            -expected.bin. The encoders take a few seconds a megapixel: writing these takes the better part of a minute.
//
//   node tools/build.ts && node bench/gen/compressed-check.ts dist/examples/compressed-check
//
// writes them there (the build prunes dist/, so write them after it). An expectations file is a little-endian u32
// byte length, that many bytes of JSON (CheckIndex, VectorIndex or EncodedIndex), padding to 4, then the data the
// index points into, each range starting at a multiple of 4: bytes, or little-endian 16-bit words where the unit is
// rg11 or unorm16.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unitOf, type DecodedUnit } from '../../examples/compressed-check/judge.ts';
import type { TextureBlockFormat } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { decodeAstc } from '../../src/pack/astc-decode.ts';
import { decodeBc5, decodeBc7 } from '../../src/pack/bc-decode.ts';
import { buildPack } from '../../src/pack/build.ts';
import { decodeEacRg11, decodeEtc2Rgb, decodeEtc2Rgba } from '../../src/pack/etc2-decode.ts';
import { mipChain } from '../../src/pack/mips.ts';
import { ASTC_VECTORS } from '../../test/pack/astc-vectors.ts';
import { ETC2_VECTORS, type Etc2VectorFormat } from '../../test/pack/etc2-vectors.ts';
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
function expectationsFile(textures: readonly object[], chunks: readonly Uint8Array[]): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify({ textures }));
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


/** The decoders' vectors and our encoders' packs the page judges, for each family it checks them for. */
export const JUDGE_FILES = {
  astc: {
    vectors: 'astc-vectors.bin',
    encoded: [
      { label: 'astc 4x4', block: [4, 4], pack: 'astc-encoded-4x4.bin', expected: 'astc-encoded-4x4-expected.bin' },
      { label: 'astc 8x8', block: [8, 8], pack: 'astc-encoded-8x8.bin', expected: 'astc-encoded-8x8-expected.bin' },
    ],
  },
  etc2: { vectors: 'etc2-vectors.bin', encoded: [{ label: 'etc2', block: null, pack: 'etc2-encoded.bin', expected: 'etc2-encoded-expected.bin' }] },
} as const;

/** One format's vectors: their blocks in a row, one block each, and what the decoder gives for the whole row. */
export interface VectorTexture {
  readonly name: string;
  readonly format: TextureBlockFormat;
  readonly unit: DecodedUnit;
  /** How the page gives it to the engine: sRGB colour, linear data, or a normal map (EAC RG11's only use). */
  readonly usage: 'baseColor' | 'orm' | 'normal';
  readonly width: number;
  readonly height: number;
  /** The level's blocks. */
  readonly blocks: readonly [offset: number, length: number];
  /** The decoder's values for every texel, in `unit`. */
  readonly decoded: readonly [offset: number, length: number];
  /** Each vector: its block's first column, and what a device must do with it (VectorKind). */
  readonly vectors: readonly { readonly name: string; readonly kind: 'ldr' | 'hdr' | 'illegal'; readonly x: number }[];
}
export interface VectorIndex { readonly textures: readonly VectorTexture[] }

/** A texture our encoder made, each level as our decoder reads it (in `unit`) beside its RGBA8 source level. */
export interface EncodedIndex {
  readonly textures: readonly { readonly name: string; readonly format: TextureBlockFormat; readonly unit: DecodedUnit; readonly levels: readonly CheckLevel[] }[];
}

/** Data ranges, each from a multiple of 4 bytes, so the page can view 16-bit values in place. */
function dataWriter(): { put(values: Uint8Array | Uint16Array): [number, number]; chunks: Uint8Array[] } {
  const chunks: Uint8Array[] = [];
  let at = 0;
  return {
    chunks,
    put(values) {
      const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
      const range: [number, number] = [at, bytes.length];
      chunks.push(bytes);
      at += bytes.length;
      const pad = (4 - (at % 4)) % 4;
      if (pad > 0) { chunks.push(new Uint8Array(pad)); at += pad; }
      return range;
    },
  };
}

/** What the decoders give for a level of blocks of `format`, in the format's unit. */
export function decodeLevel(format: TextureBlockFormat, blocks: Uint8Array, width: number, height: number): Uint8Array | Uint16Array {
  if (format === 'eac-rg11unorm') return decodeEacRg11(blocks, width, height);
  if (format.startsWith('etc2-rgb8')) return decodeEtc2Rgb(blocks, width, height);
  if (format.startsWith('etc2-rgba8')) return decodeEtc2Rgba(blocks, width, height);
  const m = /^astc-(\d+)x(\d+)-unorm(-srgb)?$/.exec(format);
  if (m === null) throw new Error(`compressed-check: no decoder of ours for ${format}`);
  return decodeAstc(blocks, width, height, Number(m[1]), Number(m[2]), m[3] !== undefined);
}

const hexBytes = (hex: string): Uint8Array => Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));

/**
 * The vectors of a family, one texture per format (and colour space): each vector's block beside the decoder's texels.
 * `notes` lists any vector whose stored texels are not what the decoder gives now (the page judges the decoder).
 */
export function vectorCheckFile(family: 'astc' | 'etc2'): { file: Uint8Array; index: VectorIndex; notes: string[] } {
  const data = dataWriter(), textures: VectorTexture[] = [], notes: string[] = [];
  const row = (format: TextureBlockFormat, usage: VectorTexture['usage'], bw: number, bh: number, vectors: readonly { name: string; kind: 'ldr' | 'hdr' | 'illegal'; block: Uint8Array; texels: ArrayLike<number> }[]): void => {
    const blocks = new Uint8Array(vectors.reduce((n, v) => n + v.block.length, 0));
    let o = 0;
    for (const v of vectors) { blocks.set(v.block, o); o += v.block.length; }
    const width = bw * vectors.length, decoded = decodeLevel(format, blocks, width, bh), unit = unitOf(format), n = unit === 'rg11' ? 2 : 4;
    vectors.forEach((v, k) => {
      for (let y = 0; y < bh; y++) {
        for (let x = 0; x < bw; x++) {
          for (let c = 0; c < n; c++) {
            if (decoded[(y * width + k * bw + x) * n + c] !== v.texels[(y * bw + x) * n + c]) {
              notes.push(`${format} '${v.name}': the decoder gives other texels than the vector holds`);
              return;
            }
          }
        }
      }
    });
    textures.push({
      name: `${format} vectors`, format, unit, usage, width, height: bh, blocks: data.put(blocks), decoded: data.put(decoded),
      vectors: vectors.map((v, k) => ({ name: v.name, kind: v.kind, x: k * bw })),
    });
  };
  if (family === 'etc2') {
    const of = (f: Etc2VectorFormat) => ETC2_VECTORS.filter((v) => v.format === f).map((v) => ({ name: v.name, kind: 'ldr' as const, block: hexBytes(v.hex), texels: v.texels }));
    row('etc2-rgb8unorm', 'orm', 4, 4, of('etc2-rgb8unorm'));
    row('etc2-rgb8unorm-srgb', 'baseColor', 4, 4, of('etc2-rgb8unorm'));
    row('etc2-rgba8unorm', 'orm', 4, 4, of('etc2-rgba8unorm'));
    row('etc2-rgba8unorm-srgb', 'baseColor', 4, 4, of('etc2-rgba8unorm'));
    row('eac-rg11unorm', 'normal', 4, 4, of('eac-rg11unorm'));
  } else {
    const footprints = [...new Set(ASTC_VECTORS.map((v) => v.footprint.join('x')))]
      .map((f) => f.split('x').map(Number) as [number, number]).sort((a, b) => a[0] * a[1] - b[0] * b[1] || a[0] - b[0]);
    for (const [bw, bh] of footprints) {
      const here = ASTC_VECTORS.filter((v) => v.footprint[0] === bw && v.footprint[1] === bh);
      row(`astc-${bw}x${bh}-unorm-srgb` as TextureBlockFormat, 'baseColor', bw, bh, here.map((v) => ({ name: v.name, kind: v.kind, block: v.block, texels: hexBytes(v.srgb) })));
      row(`astc-${bw}x${bh}-unorm` as TextureBlockFormat, 'orm', bw, bh, here.map((v) => ({
        name: v.name, kind: v.kind, block: v.block, texels: Array.from({ length: v.linear.length / 4 }, (_, i) => parseInt(v.linear.slice(i * 4, i * 4 + 4), 16)),
      })));
    }
  }
  return { file: expectationsFile(textures, data.chunks), index: { textures }, notes };
}

/**
 * The example pack's two textures packed by our encoder of `family` (ASTC in `block`), and every level of each variant
 * as our decoder reads it beside the source level. `size` makes smaller textures (tests); the page uses the full size.
 */
export async function encodedCheckFiles(family: 'astc' | 'etc2', block: readonly [number, number] | null, size = FOLIAGE_SIZE): Promise<{ pack: Uint8Array; expected: Uint8Array; index: EncodedIndex }> {
  const result = buildPack([{ file: 'foliage.glb', bytes: foliageGlb(size) }], { compress: [family], ...(block === null ? {} : { astcBlock: block }), codecs: nodeCodecs });
  if (result.warnings.length > 0) throw new Error(`compressed-check: the ${family} pack warns: ${result.warnings.join('; ')}`);
  const content = await (await openPack(result.bytes)).content(['foliage'], { compression: { [family]: true } });
  const sources: Record<string, { rgba: Uint8Array; srgb: boolean }> = { leaf_sheet: { rgba: leafSheet(size), srgb: true }, bark_normal: { rgba: normalMap(size), srgb: false } };
  const data = dataWriter();
  const textures = content.textures.map((t) => {
    const c = t.compressed, source = sources[t.name ?? ''];
    if (c === undefined || source === undefined) throw new Error(`compressed-check: texture ${t.name} did not load as a variant of a known source`);
    const chain = mipChain(source.rgba, size, size, source.srgb);
    const levels = c.levels.map((blocks, i): CheckLevel => {
      const width = Math.max(1, c.width >> i), height = Math.max(1, c.height >> i);
      return { width, height, decoded: data.put(decodeLevel(c.format, blocks, width, height)), source: data.put(chain[i].rgba) };
    });
    return { name: t.name!, format: c.format, unit: unitOf(c.format), levels };
  });
  return { pack: result.bytes, expected: expectationsFile(textures, data.chunks), index: { textures } };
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
  for (const family of ['astc', 'etc2'] as const) {
    const judged = JUDGE_FILES[family], vectors = vectorCheckFile(family);
    for (const note of vectors.notes) console.warn(`note: ${note}`);
    writeFileSync(join(dir, judged.vectors), vectors.file);
    console.log(`${family}: wrote ${join(dir, judged.vectors)} (${vectors.index.textures.length} textures, ${vectors.index.textures.reduce((n, t) => n + t.vectors.length, 0)} blocks)`);
    for (const e of judged.encoded) {
      const start = performance.now(), { pack, expected } = await encodedCheckFiles(family, e.block);
      writeFileSync(join(dir, e.pack), pack);
      writeFileSync(join(dir, e.expected), expected);
      console.log(`${e.label}: wrote ${join(dir, e.pack)} (${pack.length} B) and ${join(dir, e.expected)} in ${((performance.now() - start) / 1000).toFixed(1)} s`);
    }
  }
}
