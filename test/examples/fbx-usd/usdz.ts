// The USDZ container, from the "Usdz File Format Specification" on openusd.org: a zip archive without compression
// or encryption, every file's data at a multiple of 64 bytes, the first file the default layer.

import { crc32 } from '../../../src/asset/pack-codec.ts';
import { fail } from '../../../src/core/assert.ts';

export interface ZipEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
}

const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50;
const MAX_ENTRIES = 4096;

/** The files of the archive in the order of its directory, as views into `zip`. */
export function readZip(zip: Uint8Array): ZipEntry[] {
  const bad = (what: string): never => fail(`usdz: ${what}`);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  const lowest = Math.max(0, end - 0xffff);
  while (end >= lowest && view.getUint32(end, true) !== END) end--;
  if (end < lowest || end < 0) bad('this is not a zip archive, or it is truncated');
  const count = view.getUint16(end + 10, true);
  if (count > MAX_ENTRIES) bad(`more than ${MAX_ENTRIES} files`);
  let at = view.getUint32(end + 16, true);
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || view.getUint32(at, true) !== CENTRAL) bad('the zip directory is corrupt');
    const size = view.getUint32(at + 20, true), nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    if (view.getUint16(at + 10, true) !== 0 || (view.getUint16(at + 8, true) & 1) !== 0) bad(`'${name}' is compressed or encrypted`);
    if (local + 30 > end || view.getUint32(local, true) !== LOCAL) bad(`the header of '${name}' is missing`);
    const data = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (data + size > end) bad(`'${name}' runs past the archive`);
    out.push({ name, bytes: zip.subarray(data, data + size) });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return out;
}

export function writeZip(entries: readonly ZipEntry[]): Uint8Array {
  const names = entries.map((e) => new TextEncoder().encode(e.name));
  const places: { local: number; padding: number; crc: number }[] = [];
  let at = 0, directory = 0;
  entries.forEach((e, i) => {
    const bare = at + 30 + names[i].length;
    let padding = (64 - (bare % 64)) % 64;
    // The padding is an extra field, which has a four-byte header of its own.
    if (padding > 0 && padding < 4) padding += 64;
    places.push({ local: at, padding, crc: crc32(e.bytes) });
    at = bare + padding + e.bytes.length;
    directory += 46 + names[i].length;
  });
  if (at + directory + 22 > 0xffffffff || entries.length > 0xffff) fail('usdz: too large for a zip archive without zip64');
  const out = new Uint8Array(at + directory + 22);
  const view = new DataView(out.buffer);
  let central = at;
  entries.forEach((e, i) => {
    const { local, padding, crc } = places[i], size = e.bytes.length, n = names[i].length;
    view.setUint32(local, LOCAL, true);
    view.setUint16(local + 4, 20, true);
    view.setUint16(local + 12, 0x21, true); // 1 January 1980: the archive carries no time of its own.
    view.setUint32(local + 14, crc, true);
    view.setUint32(local + 18, size, true);
    view.setUint32(local + 22, size, true);
    view.setUint16(local + 26, n, true);
    view.setUint16(local + 28, padding, true);
    out.set(names[i], local + 30);
    if (padding > 0) {
      view.setUint16(local + 30 + n, 0x1986, true);
      view.setUint16(local + 32 + n, padding - 4, true);
    }
    out.set(e.bytes, local + 30 + n + padding);
    view.setUint32(central, CENTRAL, true);
    view.setUint16(central + 4, 20, true);
    view.setUint16(central + 6, 20, true);
    view.setUint16(central + 14, 0x21, true);
    view.setUint32(central + 16, crc, true);
    view.setUint32(central + 20, size, true);
    view.setUint32(central + 24, size, true);
    view.setUint16(central + 28, n, true);
    view.setUint32(central + 42, local, true);
    out.set(names[i], central + 46);
    central += 46 + n;
  });
  view.setUint32(central, END, true);
  view.setUint16(central + 8, entries.length, true);
  view.setUint16(central + 10, entries.length, true);
  view.setUint32(central + 12, directory, true);
  view.setUint32(central + 16, at, true);
  return out;
}
