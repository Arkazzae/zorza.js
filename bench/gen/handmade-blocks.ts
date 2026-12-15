// Blocks built by hand from the Khronos Data Format Specification whose decoded texels are known by construction, for
// the GPU check of ASTC and ETC2/EAC uploads (examples/compressed-check, bench/gen/compressed-check.ts) until the
// encoders exist. Every block is one flat colour:
//
//   ASTC        a 2D void-extent block (KDFS "Void-Extent Blocks"): bits 0–8 0x1FC, bit 9 0 (LDR), bits 10–11 1, the
//               extent all ones (ignored), then R, G, B, A as UNORM16. A component v·257 decodes to v on both the
//               unorm8 and the float16 path, and to the 8-bit sRGB value v in an sRGB format.
//   ETC2 RGB8   a 'planar' block (KDFS "Format RGB ETC2", layout g) with its three base colours equal, so every texel
//               is the base colour: R and B 6 bits, G 7 bits, widened by repeating their top bits. The bits the layout
//               leaves free are set so the mode selection reads planar (R + Rd and G + Gd inside 0–31, B + Bd outside).
//   EAC         an alpha or R11 block whose pixel indices all pick modifier 0 (table 13, index 4), multiplier 1: alpha
//               decodes to the base codeword, R11 to (8·base + 4) / 2047.
//   ETC2 RGBA8  an EAC alpha block, then an ETC2 RGB8 block; EAC RG11 an R11 block for R, then one for G.
//
// ETC2 and EAC words are big-endian 64-bit integers (q0 the most significant byte); ASTC blocks are little-endian
// 128-bit integers. Also a minimal KTX2 writer, for giving such levels to the packer as pre-encoded variants.

import type { TextureBlockFormat } from '../../src/asset/pack-format.ts';
import { BLOCK_FORMAT_INFO, blockLevelBytes } from '../../src/gpu/block-formats.ts';

/** A 16-byte ASTC void-extent block of one LDR colour (8-bit components). */
export function astcVoidExtent(r: number, g: number, b: number, a: number): Uint8Array {
  const out = new Uint8Array(16), dv = new DataView(out.buffer);
  out.set([0xfc, 0xfd, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  [r, g, b, a].forEach((v, i) => dv.setUint16(8 + i * 2, v * 257, true));
  return out;
}

/** An 8-byte ETC2 RGB8 planar block whose texels are all (r6, g7, b6) widened: r6, b6 in 0–63, g7 in 0–127. */
export function etc2Planar(r6: number, g7: number, b6: number): Uint8Array {
  let hi = 0, lo = 0;
  // Bits 63–32 (hi, bit i of hi is bit 32 + i) and 31–0 (lo) of layout g, O = H = V.
  hi |= (r6 & 0x3f) << 25; // R at 62–57
  hi |= ((g7 >> 6) & 1) << 24; // G6 at 56
  hi |= (g7 & 0x3f) << 17; // G5–0 at 54–49
  hi |= ((b6 >> 5) & 1) << 16; // B5 at 48
  hi |= ((b6 >> 3) & 3) << 11; // B4–3 at 44–43
  hi |= (b6 & 7) << 7; // B2–0 at 41–39
  hi |= ((r6 >> 1) & 0x1f) << 2; // RH5–1 at 38–34
  hi |= 1 << 1; // the D bit, 33
  hi |= r6 & 1; // RH0 at 32
  lo = ((g7 & 0x7f) << 25) | ((b6 & 0x3f) << 19) | ((r6 & 0x3f) << 13) | ((g7 & 0x7f) << 6) | (b6 & 0x3f);
  // The free bits (63, 55, 47–45, 42) chosen so R + Rd and G + Gd stay in 0–31 and B + Bd leaves it.
  const field = (word: number, top: number, bits: number): number => (word >>> (top - 32 - bits + 1)) & ((1 << bits) - 1);
  const signed3 = (v: number): number => (v & 4 ? v - 8 : v);
  if (field(hi, 62, 4) + signed3(field(hi, 58, 3)) < 0) hi |= 1 << 31; // Rsel = bit 63 + R5–2
  if (field(hi, 54, 4) + signed3(field(hi, 50, 3)) < 0) hi |= 1 << 23; // Gsel = bit 55 + G5–2
  const b43 = (b6 >> 3) & 3, b21 = (b6 >> 1) & 3;
  if (b43 + b21 >= 4) hi |= 7 << 13; // Bsel 28 + B4–3 with Bd = B2–1 ≥ 0: past 31
  else hi |= 1 << 10; // Bsel B4–3 with Bd = −4 + B2–1: below 0
  const out = new Uint8Array(8), dv = new DataView(out.buffer);
  dv.setUint32(0, hi >>> 0);
  dv.setUint32(4, lo >>> 0);
  return out;
}

/** The 8-bit texel colour of an ETC2 planar block of (r6, g7, b6). */
export function etc2PlanarColour(r6: number, g7: number, b6: number): [number, number, number] {
  return [(r6 << 2) | (r6 >> 4), (g7 << 1) | (g7 >> 6), (b6 << 2) | (b6 >> 4)];
}

/** An 8-byte EAC block (alpha of RGBA8, or R11) with every texel at modifier 0 from `base`. */
export function eacFlat(base: number): Uint8Array {
  const out = new Uint8Array(8);
  out[0] = base;
  out[1] = (1 << 4) | 13; // multiplier 1, table 13
  // 16 indices of 100b, pixel a first, from bit 47 down: the 48 bits repeat 100 100 …, that is 0x924924924924.
  out.set([0x92, 0x49, 0x24, 0x92, 0x49, 0x24], 2);
  return out;
}

/** An R11 channel's 8-bit readback of an EAC block of `base`: (8·base + 4) / 2047, rounded to 8 bits. */
export function r11Value(base: number): number {
  return Math.round((255 * (base * 8 + 4)) / 2047);
}

/** One block's colour, in what each family stores: 8-bit RGBA (ASTC, the alpha of ETC2 RGBA8, the EAC bases). */
export interface BlockColour {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** A block of `format` holding `c`, and the RGBA8 every texel of it decodes to (R and G of EAC RG11, B 0, A 255). */
export function flatBlock(format: TextureBlockFormat, c: BlockColour): { block: Uint8Array; texel: [number, number, number, number] } {
  const f = BLOCK_FORMAT_INFO[format];
  if (f.family === 'astc') return { block: astcVoidExtent(c.r, c.g, c.b, c.a), texel: [c.r, c.g, c.b, c.a] };
  if (format === 'eac-rg11unorm') {
    const block = new Uint8Array(16);
    block.set(eacFlat(c.r), 0);
    block.set(eacFlat(c.g), 8);
    return { block, texel: [r11Value(c.r), r11Value(c.g), 0, 255] };
  }
  // ETC2: the colour to 6, 7 and 6 bits, as planar stores it.
  const r6 = c.r >> 2, g7 = c.g >> 1, b6 = c.b >> 2, rgb = etc2PlanarColour(r6, g7, b6);
  if (f.blockBytes === 8) return { block: etc2Planar(r6, g7, b6), texel: [...rgb, 255] };
  const block = new Uint8Array(16);
  block.set(eacFlat(c.a), 0);
  block.set(etc2Planar(r6, g7, b6), 8);
  return { block, texel: [...rgb, c.a] };
}

/**
 * A texture of `format` at w × h whose every block is flat, its colour `colour(level, bx, by)`, with its full chain:
 * the levels' blocks, and each level's texels as they decode (RGBA8, rows top to bottom).
 */
export function flatTexture(format: TextureBlockFormat, w: number, h: number, colour: (level: number, bx: number, by: number) => BlockColour): {
  levels: Uint8Array[]; decoded: Uint8Array[];
} {
  const f = BLOCK_FORMAT_INFO[format], count = 32 - Math.clz32(Math.max(w, h));
  const levels: Uint8Array[] = [], decoded: Uint8Array[] = [];
  for (let k = 0; k < count; k++) {
    const lw = Math.max(1, w >> k), lh = Math.max(1, h >> k), across = Math.ceil(lw / f.blockWidth), down = Math.ceil(lh / f.blockHeight);
    const blocks = new Uint8Array(blockLevelBytes(format, lw, lh)), texels = new Uint8Array(lw * lh * 4);
    for (let by = 0; by < down; by++) {
      for (let bx = 0; bx < across; bx++) {
        const { block, texel } = flatBlock(format, colour(k, bx, by));
        blocks.set(block, (by * across + bx) * f.blockBytes);
        for (let y = by * f.blockHeight; y < Math.min(lh, (by + 1) * f.blockHeight); y++) {
          for (let x = bx * f.blockWidth; x < Math.min(lw, (bx + 1) * f.blockWidth); x++) texels.set(texel, (y * lw + x) * 4);
        }
      }
    }
    levels.push(blocks);
    decoded.push(texels);
  }
  return { levels, decoded };
}

/** Vulkan's number for each format a pack takes (vk.xml), for the KTX2 header. */
export function vkFormatOf(format: TextureBlockFormat): number {
  const fixed: Record<string, number> = {
    'bc5-rg-unorm': 141, 'bc7-rgba-unorm': 145, 'bc7-rgba-unorm-srgb': 146, 'etc2-rgb8unorm': 147, 'etc2-rgb8unorm-srgb': 148,
    'etc2-rgba8unorm': 151, 'etc2-rgba8unorm-srgb': 152, 'eac-rg11unorm': 155,
  };
  if (fixed[format] !== undefined) return fixed[format];
  const footprints = ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'];
  const m = /^astc-(\d+x\d+)-unorm(-srgb)?$/.exec(format)!;
  return 157 + 2 * footprints.indexOf(m[1]) + (m[2] ? 1 : 0);
}

/** A KTX2 file of one 2D texture's levels, whole (no supercompression, no data format descriptor), rows top to bottom. */
export function ktx2File(format: TextureBlockFormat, width: number, height: number, levels: readonly Uint8Array[]): Uint8Array {
  const kv = [...new TextEncoder().encode('KTXorientation'), 0, ...new TextEncoder().encode('rd'), 0];
  const kvd = [kv.length & 255, kv.length >> 8, 0, 0, ...kv];
  while (kvd.length % 4 !== 0) kvd.push(0);
  const kvdOffset = 80 + levels.length * 24;
  let at = Math.ceil((kvdOffset + kvd.length) / 16) * 16;
  const offsets: number[] = [];
  for (let k = levels.length - 1; k >= 0; k--) {
    offsets[k] = at;
    at = Math.ceil((at + levels[k].length) / 16) * 16;
  }
  const out = new Uint8Array(at), dv = new DataView(out.buffer);
  out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
  [vkFormatOf(format), 1, width, height, 0, 0, 1, levels.length, 0].forEach((v, i) => dv.setUint32(12 + i * 4, v, true));
  dv.setUint32(56, kvdOffset, true);
  dv.setUint32(60, kvd.length, true);
  out.set(kvd, kvdOffset);
  levels.forEach((l, k) => {
    dv.setUint32(80 + k * 24, offsets[k], true);
    dv.setUint32(80 + k * 24 + 8, l.length, true);
    dv.setUint32(80 + k * 24 + 16, l.length, true);
    out.set(l, offsets[k]);
  });
  return out;
}
