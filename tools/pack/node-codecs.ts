// Node's zlib as the packer's codecs (BuildOptions.codecs): what the CLI packs with. Node scripts and tests that pass
// them get the CLI's packs, byte for byte.

import * as zlib from 'node:zlib';
import type { Inflate, PackCodecs } from '../../src/pack/codecs.ts';

const inflate: Inflate = (bytes) => new Uint8Array(zlib.inflateSync(bytes));

export const nodeCodecs = {
  deflateRaw: (bytes: Uint8Array, { level, memLevel }: { level: number; memLevel: number }): Uint8Array =>
    new Uint8Array(zlib.deflateRawSync(bytes, { level, memLevel, windowBits: 15, strategy: zlib.constants.Z_DEFAULT_STRATEGY })),
  inflate,
  // Node releases without Zstandard (before 22.15 and 23.8) leave it out, and the packer refuses Zstandard KTX2 files.
  ...(typeof zlib.zstdDecompressSync === 'function' ? { zstdDecompress: (bytes: Uint8Array) => new Uint8Array(zlib.zstdDecompressSync(bytes)) } : {}),
} satisfies PackCodecs;
