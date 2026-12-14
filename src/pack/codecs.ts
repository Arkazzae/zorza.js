// The compression codecs the packer is given (BuildOptions.codecs). The packer compresses and decompresses only
// through these functions: the CLI passes Node's zlib (tools/pack/node-codecs.ts), and the packer's output then
// matches it byte for byte.
//
// A codec the caller does not give is the packer's own (resolveCodecs): deflateRaw from deflate.ts and inflate from
// inflate.ts, so the packer runs in a browser with nothing to configure. Their packs read the same as Node's and have
// other bytes. Zstandard has no codec of the packer's own: an option that needs a missing codec is refused before any
// input is read (buildPack), never degraded into a different pack.

import { deflateRaw } from './deflate.ts';
import { GlbError } from './glb.ts';
import { inflate } from './inflate.ts';

/**
 * Compression settings in zlib's terms (level 0–9, memLevel 1–9, 15 window bits, the default strategy).
 * @experimental
 */
export interface DeflateSettings {
  readonly level: number;
  readonly memLevel: number;
}

/**
 * Inflates a zlib stream (RFC 1950) into at most `maxBytes` bytes of output; data that would give more is refused. The
 * caller passes what it expects, from headers it has validated.
 */
export type Inflate = (bytes: Uint8Array, maxBytes: number) => Uint8Array;

/** @experimental The codecs buildPack compresses and decompresses with (BuildOptions.codecs). */
export interface PackCodecs {
  /**
   * Raw DEFLATE (RFC 1951) of `bytes` with `settings`: deflate-raw sections, volume slice predictors, and the PNG
   * atlases of impostors. Another compressor gives a pack that reads the same but has other bytes.
   */
  readonly deflateRaw?: (bytes: Uint8Array, settings: DeflateSettings) => Uint8Array;
  /**
   * Inflates a zlib stream (RFC 1950) into at most `maxBytes` bytes of output; data that would give more is refused. The
   * image data of PNG files, and zlib-supercompressed KTX2 levels.
   */
  readonly inflate?: Inflate;
  /**
   * Decompresses a Zstandard frame (RFC 8878) into at most `maxBytes` bytes of output; data that would give more is
   * refused. Zstandard-supercompressed KTX2 levels.
   */
  readonly zstdDecompress?: (bytes: Uint8Array, maxBytes: number) => Uint8Array;
}

export type CodecName = keyof PackCodecs;

/** The codecs buildPack works with: the caller's, and the packer's own deflateRaw and inflate where it gave none. */
export type ResolvedCodecs = PackCodecs & Required<Pick<PackCodecs, 'deflateRaw' | 'inflate'>>;

export function resolveCodecs(codecs: PackCodecs = {}): ResolvedCodecs {
  return { ...codecs, deflateRaw: codecs.deflateRaw ?? deflateRaw, inflate: codecs.inflate ?? inflate };
}

/** The codec `name` of `codecs`, or a refusal naming `what` needs it and the missing codec. */
export function requireCodec<N extends CodecName>(codecs: PackCodecs, name: N, what: string): NonNullable<PackCodecs[N]> {
  const codec = codecs[name];
  if (codec === undefined) throw new GlbError(`${what} needs the ${name} codec (BuildOptions.codecs.${name})`);
  return codec as NonNullable<PackCodecs[N]>;
}
