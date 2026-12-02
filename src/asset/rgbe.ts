// Radiance picture format: https://radsite.lbl.gov/radiance/refer/Notes/picture_format.html
import { fail } from '../core/assert.ts';

export interface RgbeImage {
  readonly width: number;
  readonly height: number;
  /** Tightly packed linear RGB triples, rows top to bottom, no exposure applied. */
  readonly data: Float32Array;
}

/** Reads a Radiance RGBE .hdr image (flat, legacy RLE, or channel RLE). */
export function parseRgbe(input: ArrayBuffer | Uint8Array): RgbeImage {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const ascii = new TextDecoder('ascii');
  let offset = 0;
  const line = (): string => {
    const end = bytes.indexOf(10, offset);
    if (end < 0) fail('RGBE: truncated header');
    const value = ascii.decode(bytes.subarray(offset, end)).trim();
    offset = end + 1;
    return value;
  };

  const signature = line();
  if (signature !== '#?RADIANCE' && signature !== '#?RGBE') fail('RGBE: expected #?RADIANCE or #?RGBE');
  let format = '';
  for (let header = line(); header !== ''; header = line()) {
    if (header.startsWith('FORMAT=')) format = header.slice(7);
  }
  if (format !== '32-bit_rle_rgbe') fail(`RGBE: unsupported format ${format || '(missing)'}`);

  const resolution = /^([+-])([XY])\s+(\d+)\s+([+-])([XY])\s+(\d+)$/.exec(line());
  if (!resolution || resolution[2] === resolution[5]) fail('RGBE: invalid resolution or scan order');
  const yMajor = resolution[2] === 'Y';
  const rows = Number(resolution[3]), columns = Number(resolution[6]);
  const width = yMajor ? columns : rows, height = yMajor ? rows : columns;
  if (width < 1 || height < 1 || width * height > 64 * 1024 * 1024) fail('RGBE: expected 1 to 64 Mi pixels');
  if (bytes.length - offset < rows * 4) fail('RGBE: truncated pixel data');

  const data = new Float32Array(width * height * 3);
  const scan = new Uint8Array(columns * 4);
  const reverseRows = resolution[1] === (yMajor ? '+' : '-');
  const reverseColumns = resolution[4] === (yMajor ? '-' : '+');
  for (let row = 0; row < rows; row++) {
    if (offset + 4 > bytes.length) fail('RGBE: truncated scanline');
    if (columns >= 8 && columns <= 32767 && bytes[offset] === 2 && bytes[offset + 1] === 2 && bytes[offset + 2] < 128) {
      if (bytes[offset + 2] * 256 + bytes[offset + 3] !== columns) fail('RGBE: scanline width does not match resolution');
      offset = decodeChannels(bytes, offset + 4, scan, columns);
    } else {
      offset = decodePixels(bytes, offset, scan);
    }
    const across = reverseRows ? rows - 1 - row : row;
    for (let column = 0; column < columns; column++) {
      const along = reverseColumns ? columns - 1 - column : column;
      const src = column * 4;
      const dst = (yMajor ? across * width + along : along * width + across) * 3;
      const exponent = scan[src + 3];
      const scale = exponent === 0 ? 0 : 2 ** (exponent - 136);
      data[dst] = scan[src] * scale;
      data[dst + 1] = scan[src + 1] * scale;
      data[dst + 2] = scan[src + 2] * scale;
    }
  }
  return { width, height, data };
}

function decodeChannels(bytes: Uint8Array, offset: number, scan: Uint8Array, columns: number): number {
  for (let channel = 0; channel < 4; channel++) {
    for (let col = 0; col < columns;) {
      if (offset >= bytes.length) fail('RGBE: truncated channel packet');
      const code = bytes[offset++];
      const repeat = code > 128;
      const count = repeat ? code - 128 : code;
      if (count === 0 || count > columns - col) fail('RGBE: invalid channel packet length');
      if (offset + (repeat ? 1 : count) > bytes.length) fail('RGBE: truncated channel packet');
      if (repeat) {
        const value = bytes[offset++];
        for (let i = 0; i < count; i++, col++) scan[col * 4 + channel] = value;
      } else {
        for (let i = 0; i < count; i++, col++) scan[col * 4 + channel] = bytes[offset++];
      }
    }
  }
  return offset;
}

function decodePixels(bytes: Uint8Array, offset: number, scan: Uint8Array): number {
  let dst = 0, shift = 0;
  while (dst < scan.length) {
    if (offset + 4 > bytes.length) fail('RGBE: truncated pixel data');
    if (bytes[offset] === 1 && bytes[offset + 1] === 1 && bytes[offset + 2] === 1) {
      const count = bytes[offset + 3] * 2 ** shift;
      if (dst === 0 || shift >= 32 || count * 4 > scan.length - dst) fail('RGBE: invalid legacy run length');
      const previous = dst - 4;
      for (let i = 0; i < count; i++, dst += 4) scan.copyWithin(dst, previous, previous + 4);
      shift += 8;
    } else {
      for (let i = 0; i < 4; i++) scan[dst++] = bytes[offset + i];
      shift = 0;
    }
    offset += 4;
  }
  return offset;
}
