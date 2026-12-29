// The reader's decompression, on the platform's DecompressionStream: sections, and the TOC of a pack whose header says
// it is stored compressed (PACK_FLAG_DEFLATE_TOC). A module of its own because tools that read a TOC without opening
// the pack (examples/texture-streaming-experiment) need the second one.

import { PACK_MAX_TOC_BYTES, PackError } from './pack-codec.ts';

/** Inflates deflate-raw data into a buffer of exactly `rawLength` bytes. */
export async function inflate(stored: Uint8Array, rawLength: number, what: string): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const writing = writer.write(stored as Uint8Array<ArrayBuffer>).then(() => writer.close());
  writing.catch(() => {}); // the read side reports the same failure
  // DEFLATE gives at most 1032 bytes for one, so a claim past twice that reserves no more and fails below.
  const out = new Uint8Array(Math.min(rawLength, stored.length * 2e3));
  let pos = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (pos + value.length > rawLength) throw new PackError(`pack: ${what} inflates to more than ${rawLength} bytes`);
      out.set(value, pos);
      pos += value.length;
    }
    await writing;
  } catch (e) {
    reader.cancel().catch(() => {});
    if (e instanceof PackError) throw e;
    throw new PackError(`pack: ${what} is not valid deflate-raw data (${(e as Error).message})`);
  }
  if (pos !== rawLength) throw new PackError(`pack: ${what} inflates to ${pos} bytes, expected ${rawLength}`);
  return out;
}

/** The most a TOC may shrink past its first MiB. Tables of 4000 near-copies of every entry reach 53, DEFLATE's end is 1032. */
const TOC_RATIO = 200;

/**
 * The JSON of a TOC stored compressed: the u32 in front is its length, which bounds what is inflated. A claim past the
 * limit, or a stored form too short to hold one, fails as data of another length does. Parsing takes up to some twenty
 * times the text, so what a small file may ask for follows from its size.
 */
export function unpackToc(stored: Uint8Array): Promise<Uint8Array> {
  const length = (stored[0] | stored[1] << 8 | stored[2] << 16 | stored[3] << 24) >>> 0;
  return inflate(stored.subarray(4), Math.min(length, PACK_MAX_TOC_BYTES, 2 ** 20 + TOC_RATIO * stored.length), 'TOC');
}
