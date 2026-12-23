// OpenEXR input for environments: single-part scanline and tiled images, written from the OpenEXR file format
// specification (openexr.com, "OpenEXR File Layout" and "Technical Introduction"). Load-time code, pure: it runs under
// Node and in a worker. Entry `zorzajs/exr`, so a game that reads no EXR loads none of it.
//
// It is asynchronous because ZIP chunks go through the platform's DecompressionStream, as pack sections do.
// The result has parseRgbe's shape: linear RGB floats of the display window, rows from the top, so
// engine.createEnvironment takes it as it takes a Radiance picture. Every count in the header is checked against the
// file before anything is sized by it.

import { fail } from '../core/assert.ts';
import { unpiz, type PizPlane } from './exr-piz.ts';
import type { RgbeImage } from './rgbe.ts';

export type { RgbeImage };

const MAGIC = 20000630;
const MAX_PIXELS = 64 * 1024 * 1024;
const MAX_CHANNELS = 128;
const MAX_CHUNK_BYTES = 256 * 1024 * 1024;
/** Display pixels taken from a file of any size: 4096 by 2048, about 96 MiB of floats. */
const FREE_DISPLAY_PIXELS = 8 * 1024 * 1024;
/** And further pixels for each byte of file, of the data window and of a display window past the free ones. */
const PIXELS_PER_BYTE = 16384;
/** The largest finite half: what an infinite value becomes, as an environment takes finite radiance only. */
const HALF_MAX = 65504;
const UINT = 0, HALF = 1, FLOAT = 2;
const NONE = 0, RLE = 1, PIZ = 4;
const COMPRESSION_NAMES = ['NONE', 'RLE', 'ZIPS', 'ZIP', 'PIZ', 'PXR24', 'B44', 'B44A', 'DWAA', 'DWAB'];
const LINES_PER_CHUNK = [1, 1, 1, 16, 32];

interface Box {
  readonly xMin: number;
  readonly yMin: number;
  readonly xMax: number;
  readonly yMax: number;
}

interface Channel {
  readonly name: string;
  readonly type: number;
  readonly xs: number;
  readonly ys: number;
}

interface Header {
  readonly channels: readonly Channel[];
  readonly compression: number;
  readonly data: Box;
  readonly display: Box;
  readonly tile: { readonly width: number; readonly height: number } | null;
  /** Where the chunk offset table starts. */
  readonly end: number;
}

function readHeader(bytes: Uint8Array, view: DataView): Header {
  if (bytes.length < 8 || view.getUint32(0, true) !== MAGIC) fail('EXR: not an OpenEXR file (wrong magic number)');
  const version = view.getUint32(4, true);
  if ((version & 0xff) !== 2) fail(`EXR: unsupported file version ${version & 0xff}`);
  if (version & 0x1000) fail('EXR: multi-part files are not supported; export a single-part file');
  if (version & 0x800) fail('EXR: deep data is not supported');
  if (version & ~(0xff | 0x200 | 0x400)) fail('EXR: unknown version flags');
  const tiled = (version & 0x200) !== 0;

  const text = new TextDecoder();
  let pos = 8;
  const string = (what: string): string => {
    const end = bytes.indexOf(0, pos);
    if (end < 0 || end - pos > 255) fail(`EXR: truncated header (${what})`);
    const value = text.decode(bytes.subarray(pos, end));
    pos = end + 1;
    return value;
  };
  let channels: Channel[] | null = null, compression = -1, data: Box | null = null, display: Box | null = null;
  let tile: Header['tile'] = null;
  for (;;) {
    const name = string('attribute name');
    if (name === '') break;
    const type = string(`type of ${name}`);
    if (pos + 4 > bytes.length) fail(`EXR: truncated header (size of ${name})`);
    const size = view.getInt32(pos, true);
    pos += 4;
    if (size < 0 || size > bytes.length - pos) fail(`EXR: attribute ${name} runs past the end of the file`);
    const at = pos, end = pos + size;
    const expect = (wanted: string, bytesNeeded: number): void => {
      if (type !== wanted || size < bytesNeeded) fail(`EXR: attribute ${name} is not a ${wanted}`);
    };
    const box = (): Box => {
      expect('box2i', 16);
      const xMin = view.getInt32(at, true), yMin = view.getInt32(at + 4, true);
      const xMax = view.getInt32(at + 8, true), yMax = view.getInt32(at + 12, true);
      const width = xMax - xMin + 1, height = yMax - yMin + 1;
      if (width < 1 || height < 1 || width * height > MAX_PIXELS) fail(`EXR: ${name} must hold 1 to 64 Mi pixels, got ${width} by ${height}`);
      return { xMin, yMin, xMax, yMax };
    };
    if (name === 'channels') {
      expect('chlist', 1);
      channels = [];
      while (pos < end && bytes[pos] !== 0) {
        const channel = string('channel name');
        if (pos + 16 > end) fail(`EXR: truncated channel ${channel}`);
        const pixelType = view.getInt32(pos, true), xs = view.getInt32(pos + 8, true), ys = view.getInt32(pos + 12, true);
        pos += 16;
        if (pixelType < UINT || pixelType > FLOAT) fail(`EXR: channel ${channel} has unknown pixel type ${pixelType}`);
        if (xs < 1 || ys < 1) fail(`EXR: channel ${channel} has invalid sampling`);
        if (channels.length === MAX_CHANNELS) fail(`EXR: more than ${MAX_CHANNELS} channels`);
        channels.push({ name: channel, type: pixelType, xs, ys });
      }
    } else if (name === 'compression') {
      expect('compression', 1);
      compression = bytes[at];
    } else if (name === 'dataWindow') {
      data = box();
    } else if (name === 'displayWindow') {
      display = box();
    } else if (name === 'tiles') {
      expect('tiledesc', 9);
      const width = view.getUint32(at, true), height = view.getUint32(at + 4, true);
      if (width < 1 || height < 1 || width > 65536 || height > 65536) fail(`EXR: invalid tile size ${width} by ${height}`);
      tile = { width, height };
    }
    pos = end;
  }
  if (!channels || channels.length === 0) fail('EXR: missing channels attribute');
  if (compression < 0) fail('EXR: missing compression attribute');
  if (!data) fail('EXR: missing dataWindow attribute');
  if (!display) fail('EXR: missing displayWindow attribute');
  if (compression > PIZ) fail(`EXR: ${COMPRESSION_NAMES[compression] ?? `compression ${compression}`} compression is not supported; use NONE, RLE, ZIPS, ZIP or PIZ`);
  if (tiled && !tile) fail('EXR: tiled file without a tiles attribute');
  return { channels, compression, data, display, tile: tiled ? tile : null, end: pos };
}

/** Samples of a channel with sampling `s` in the coordinates `min .. max`. */
const samples = (min: number, max: number, s: number): number => Math.floor(max / s) - Math.ceil(min / s) + 1;

/** Undoes the byte predictor and the split into even and odd bytes that RLE and ZIP chunks are stored with. */
function unpredict(from: Uint8Array, out: Uint8Array): void {
  for (let i = 1; i < from.length; i++) from[i] = from[i - 1] + from[i] - 128;
  const half = (from.length + 1) >> 1;
  for (let i = 0; i < from.length; i++) out[i] = from[i & 1 ? half + (i >> 1) : i >> 1];
}

function unrle(data: Uint8Array, out: Uint8Array): void {
  let at = 0;
  for (let i = 0; i < data.length;) {
    const count = (data[i++] << 24) >> 24;
    const n = count < 0 ? -count : count + 1;
    if (at + n > out.length || i + (count < 0 ? n : 1) > data.length) fail('EXR: RLE data does not fit the chunk');
    if (count < 0) {
      out.set(data.subarray(i, i + n), at);
      i += n;
    } else {
      out.fill(data[i++], at, at + n);
    }
    at += n;
  }
  if (at !== out.length) fail(`EXR: RLE data gives ${at} bytes, the chunk holds ${out.length}`);
}

/** A zlib stream (ZIP and ZIPS chunks) of exactly `length` bytes, through the platform's own decompressor. */
async function unzip(data: Uint8Array, length: number, chunk: number): Promise<Uint8Array> {
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter(), reader = stream.readable.getReader();
  const writing = writer.write(data as Uint8Array<ArrayBuffer>).then(() => writer.close());
  writing.catch(() => {}); // the read side reports the same failure
  const out = new Uint8Array(length);
  let at = 0, problem = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > length - at) { problem = `inflates to more than ${length} bytes`; break; }
      out.set(value, at);
      at += value.length;
    }
    if (!problem) await writing;
  } catch (error) {
    problem = `is not valid zlib data (${(error as Error).message})`;
  }
  if (problem) {
    reader.cancel().catch(() => {});
    fail(`EXR: chunk ${chunk} ${problem}`);
  }
  if (at !== length) fail(`EXR: chunk ${chunk} inflates to ${at} bytes, expected ${length}`);
  return out;
}

/** A half float's value: the three classes of IEEE 754 binary16. */
function half(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1, exponent = (bits >> 10) & 31, mantissa = bits & 1023;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 31) return mantissa === 0 ? sign * Infinity : NaN;
  return sign * (1024 + mantissa) * 2 ** (exponent - 25);
}

/** An environment takes finite radiance of zero or more: negatives and NaN become 0, infinity the largest half. */
const radiance = (v: number): number => (v > 0 ? (v === Infinity ? HALF_MAX : v) : 0);

/** Which output components (0 R, 1 G, 2 B) each channel fills: by name R, G and B, or Y as grey. */
function targets(channels: readonly Channel[]): (readonly number[] | null)[] {
  const names = channels.map(c => c.name);
  const colour = ['R', 'G', 'B'].some(n => names.includes(n));
  if (!colour && !names.includes('Y')) fail(`EXR: no R, G, B or Y channel (has ${names.join(', ')})`);
  if (!colour && (names.includes('RY') || names.includes('BY'))) fail('EXR: luminance-chroma images (Y, RY, BY) are not supported');
  return channels.map(c => {
    const to = colour ? (c.name === 'R' ? [0] : c.name === 'G' ? [1] : c.name === 'B' ? [2] : null) : c.name === 'Y' ? [0, 1, 2] : null;
    if (to && (c.xs !== 1 || c.ys !== 1)) fail(`EXR: channel ${c.name} is subsampled, which is not supported`);
    return to;
  });
}

/**
 * Reads an OpenEXR image as linear RGB, resolving to the shape parseRgbe returns: the display window (pixels outside the data window
 * are black, data outside the display window is cut), from the R, G and B channels (a missing one is 0) or from Y alone
 * as grey. Other channels, alpha among them, are ignored. Negative values and NaN become 0 and infinity 65504.
 *
 * Supported: single-part scanline and tiled files (the full-resolution level), half, float and uint channels, and the
 * NONE, RLE, ZIPS, ZIP and PIZ compressions. PXR24, B44, B44A, DWAA, DWAB, multi-part, deep and luminance-chroma
 * files are refused by name.
 */
export async function parseExr(input: ArrayBuffer | Uint8Array): Promise<RgbeImage> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = readHeader(bytes, view);
  const { channels, compression, data, display, tile } = header;
  const to = targets(channels);
  const dataWidth = data.xMax - data.xMin + 1, dataHeight = data.yMax - data.yMin + 1;
  const width = display.xMax - display.xMin + 1, height = display.yMax - display.yMin + 1;

  const lines = LINES_PER_CHUNK[compression];
  const across = tile ? Math.ceil(dataWidth / tile.width) : 1;
  const down = tile ? Math.ceil(dataHeight / tile.height) : Math.ceil(dataHeight / lines);
  const chunks = across * down;
  if (header.end + chunks * 8 > bytes.length) fail('EXR: the chunk offset table runs past the end of the file');
  const bytesPerPixel = channels.reduce((sum, c) => sum + (c.type === HALF ? 2 : 4), 0);
  const chunkPixels = tile ? Math.min(tile.width, dataWidth) * Math.min(tile.height, dataHeight) : dataWidth * Math.min(lines, dataHeight);
  if (chunkPixels * bytesPerPixel > MAX_CHUNK_BYTES) fail('EXR: a chunk is larger than 256 MiB');
  // Stored or packed, the chunks cannot describe more than this many pixels per byte of file (RLE 64, DEFLATE about
  // 1032 and PIZ's runs more), so a header that claims a picture its file cannot hold is refused before allocating.
  if (width * height > MAX_PIXELS || dataWidth * dataHeight / PIXELS_PER_BYTE > bytes.length) fail('EXR: the file is too short for its data window');
  // The display window is what is allocated, and its pixels outside the data window cost the file nothing: a crop
  // in a picture up to the free size loads however small its file, and a larger one needs the bytes to match.
  if (width * height > FREE_DISPLAY_PIXELS + bytes.length * PIXELS_PER_BYTE) fail('EXR: the file is too short for its display window');

  const out = new Float32Array(width * height * 3);
  for (let chunk = 0; chunk < chunks; chunk++) {
    const offset = Number(view.getBigUint64(header.end + chunk * 8, true));
    const headerBytes = tile ? 20 : 8;
    if (offset < header.end + chunks * 8 || offset > bytes.length - headerBytes) fail(`EXR: chunk ${chunk} has an invalid offset (an incomplete file?)`);
    let x0 = data.xMin, y0: number, columns = dataWidth, rows: number;
    if (tile) {
      const tx = view.getInt32(offset, true), ty = view.getInt32(offset + 4, true);
      const lx = view.getInt32(offset + 8, true), ly = view.getInt32(offset + 12, true);
      if (tx !== chunk % across || ty !== Math.floor(chunk / across) || lx !== 0 || ly !== 0) fail(`EXR: chunk ${chunk} is not the tile its offset names`);
      x0 = data.xMin + tx * tile.width;
      y0 = data.yMin + ty * tile.height;
      columns = Math.min(tile.width, data.xMax - x0 + 1);
      rows = Math.min(tile.height, data.yMax - y0 + 1);
    } else {
      y0 = view.getInt32(offset, true);
      if (y0 !== data.yMin + chunk * lines) fail(`EXR: chunk ${chunk} starts at line ${y0}, expected ${data.yMin + chunk * lines}`);
      rows = Math.min(lines, data.yMax - y0 + 1);
    }
    const size = view.getInt32(offset + headerBytes - 4, true);
    if (size < 0 || size > bytes.length - offset - headerBytes) fail(`EXR: chunk ${chunk} runs past the end of the file`);
    const packed = bytes.subarray(offset + headerBytes, offset + headerBytes + size);

    const planes: PizPlane[] = channels.map(c => ({
      nx: samples(x0, x0 + columns - 1, c.xs),
      ny: samples(y0, y0 + rows - 1, c.ys),
      words: c.type === HALF ? 1 : 2,
      has: (row: number) => (y0 + row) % c.ys === 0,
    }));
    const expected = planes.reduce((sum, p) => sum + p.nx * p.ny * p.words * 2, 0);
    let raw = packed;
    // A chunk that would not shrink is stored as it is, whatever the file's compression.
    if (size !== expected) {
      if (compression === NONE || size > expected) fail(`EXR: chunk ${chunk} holds ${size} bytes, expected ${expected}`);
      raw = new Uint8Array(expected);
      if (compression === RLE) {
        const coded = new Uint8Array(expected);
        unrle(packed, coded);
        unpredict(coded, raw);
      } else if (compression === PIZ) {
        unpiz(packed, planes, rows, raw);
      } else {
        unpredict(await unzip(packed, expected, chunk), raw);
      }
    }

    const values = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let at = 0;
    for (let row = 0; row < rows; row++) {
      const y = y0 + row, targetRow = y - display.yMin;
      for (let c = 0; c < channels.length; c++) {
        if (!planes[c].has(row)) continue;
        const type = channels[c].type, step = type === HALF ? 2 : 4, fill = to[c];
        if (fill && targetRow >= 0 && targetRow < height) {
          const first = Math.max(0, display.xMin - x0), last = Math.min(columns, display.xMax - x0 + 1);
          for (let i = first; i < last; i++) {
            const source = at + i * step;
            const value = radiance(type === HALF ? half(values.getUint16(source, true))
              : type === FLOAT ? values.getFloat32(source, true) : values.getUint32(source, true));
            const pixel = (targetRow * width + x0 + i - display.xMin) * 3;
            for (const k of fill) out[pixel + k] = value;
          }
        }
        at += planes[c].nx * step;
      }
    }
  }
  return { width, height, data: out };
}
