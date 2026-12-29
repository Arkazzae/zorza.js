// Pack format (*.bin, magic 'ZRZ1'): the module that the packer (src/pack/) and the runtime reader
// (src/asset/pack-reader.ts) import. It re-exports pack-codec.ts (constants, header, vertex layouts, quantisers and
// CRC-32), pack-toc.ts (the TOC types and section layouts), pack-clip-codec.ts (the reduced clip codec) and
// pack-toc-check.ts (TOC validation). Pure: no DOM, no node: imports.
//
// File layout (little-endian), ARCHITECTURE.md §8. Files are named *.bin
// (some hosts serve only a fixed list of extensions); the magic identifies them.
//
//   0   u32  magic 'ZRZ1'
//   4   u32  format version
//   8   u64  TOC offset, always 32
//   16  u32  TOC stored byte length (exact, without padding)
//   20  u32  flags: bit 0, the TOC is stored as u32 JSON length + deflate-raw JSON; every other bit is 0
//   24  u32  CRC-32 of the stored TOC bytes
//   28  u32  CRC-32 of header bytes 0..27
//   32  TOC (UTF-8 JSON, or its compressed form above), zero-padded up to the first section (a multiple of 8)
//   ..  sections in loading-priority order, ascending offsets, each 8-aligned,
//       raw or deflate-raw; the file ends where the last section ends
//
// The TOC comes first so a sequential stream can hand out each section as
// soon as its bytes have arrived (a host may not honour HTTP range requests).

export * from './pack-codec.ts';
export * from './pack-toc.ts';
export * from './pack-clip-codec.ts';

import type { PackToc } from './pack-toc.ts';
import { parseBaseToc, tocFields, validateBaseToc } from './pack-toc-check.ts';
import { checkAuthoredScenes } from './pack-toc-authored.ts';

export function validatePackToc(value: unknown, tocEnd: number): PackToc {
  return checkAuthoredScenes(tocFields, validateBaseToc(value, tocEnd));
}

export function parsePackToc(bytes: Uint8Array, tocEnd: number): PackToc {
  return checkAuthoredScenes(tocFields, parseBaseToc(bytes, tocEnd));
}
