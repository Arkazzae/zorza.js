// Node's zlib as the packer's codecs (BuildOptions.codecs): what the CLI packs with. Node scripts and tests that pass
// them get the CLI's packs, byte for byte.
//
// Decompression stops at the caller's `maxBytes` (Node's maxOutputLength, which must be at least 1; a caller that
// expects nothing gets at most one byte and refuses it by length): data that would give more throws Node's RangeError
// (ERR_BUFFER_TOO_LARGE), which the packer turns into a GlbError where it calls the codec.

import * as zlib from 'node:zlib';
import type { Inflate, PackCodecs } from '../../src/pack/codecs.ts';

const limit = (maxBytes: number): { maxOutputLength: number } => ({ maxOutputLength: Math.max(1, maxBytes) });

const inflate: Inflate = (bytes, maxBytes) => new Uint8Array(zlib.inflateSync(bytes, limit(maxBytes)));

export const nodeCodecs = {
  deflateRaw: (bytes: Uint8Array, { level, memLevel }: { level: number; memLevel: number }): Uint8Array =>
    new Uint8Array(zlib.deflateRawSync(bytes, { level, memLevel, windowBits: 15, strategy: zlib.constants.Z_DEFAULT_STRATEGY })),
  inflate,
  // Node releases without Zstandard (before 22.15 and 23.8) leave it out, and the packer refuses Zstandard KTX2 files.
  ...(typeof zlib.zstdDecompressSync === 'function'
    ? { zstdDecompress: (bytes: Uint8Array, maxBytes: number) => new Uint8Array(zlib.zstdDecompressSync(bytes, limit(maxBytes))) }
    : {}),
} satisfies PackCodecs;
