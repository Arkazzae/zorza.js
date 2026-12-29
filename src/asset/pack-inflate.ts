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

/** The JSON of a TOC stored compressed: the u32 it starts with is its length, which bounds what is inflated. */
export function unpackToc(stored: Uint8Array): Promise<Uint8Array> {
  const length = stored.length > 4 ? new DataView(stored.buffer, stored.byteOffset).getUint32(0, true) : 0;
  // 0 is also a stored form too short to hold a length.
  if (length === 0 || length > PACK_MAX_TOC_BYTES) return Promise.reject(new PackError(`pack: unpacked TOC length ${length} is out of range`));
  return inflate(stored.subarray(4), length, 'TOC');
}
