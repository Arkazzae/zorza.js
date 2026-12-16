// The messages between the pack workers' client (workers.ts, zorzajs/pack) and a pack worker (worker.ts,
// zorzajs/pack/worker), and the batch geometry both sides compute on their own.
//
// One port, the builder, runs a build's first part: it answers a build request with batches messages (each texture's
// encode jobs, each level cut into bands of whole block rows, put together into batches, every batch its own pair of
// transferred buffers), then a prepared message. The client queues the batches and hands each to whichever port is
// free, the builder's among them, in an encode request; each answers with the batch's blocks. A batch whose port
// failed goes back to the builder in a redo request: it makes the jobs of the batch's textures again (they are the
// same) and encodes that batch itself. When every batch's blocks are in, a finish request takes them to the builder
// in batch order, and it answers with the pack. Each port holds at most one request at a time, and every reply names
// its request's id.

import type { TextureBlockFormat } from '../asset/pack-format.ts';
import { BLOCK_FORMAT_INFO, TEXTURE_BLOCK_FORMATS, textureLevelBytes } from '../asset/texture-variant-formats.ts';
import type { BuildOptions, PackInput, PackResult } from './build.ts';
import { MAX_PNG_SIDE, MAX_PNG_TEXELS } from './png-pixels.ts';

/** Raised when a message changes shape; a port on another version answers with a malformed reply. */
export const PACK_PROTOCOL = 1;

/** Texels a band holds at most, unless one block row of its level is wider (PackWorkersOptions.bandTexels). */
export const DEFAULT_BAND_TEXELS = 65_536;
/** The largest bandTexels: an image the packer decodes, whole. */
export const MAX_BAND_TEXELS = MAX_PNG_TEXELS;
/**
 * Texels a batch holds at least: one band this large, or smaller bands (a level's last, a small level whole, of any
 * texture) put together until they reach it. The builder encodes the smaller bands left at the end of a build itself,
 * so every batch the client holds pays for its own overhead with its pixels.
 */
export const MIN_BATCH_TEXELS = 4096;
/**
 * What a batch costs the calling thread beyond its pixels, its shapes and its blocks, against the bound of a build's
 * working memory (the sum of the inputs' budgets): its record, its buffers' objects and its places in the build's
 * lists. Measured under Node 26 (Linux x64) for a batch of one band of 64 × 64 that crossed a MessageChannel: 1,550
 * bytes (580 handed over without one). Spread over MIN_BATCH_TEXELS, a byte a texel, where an image's budget charge is
 * 48 bytes a texel of its largest level for each format (budget.ts chargeVariants).
 */
export const BATCH_OVERHEAD_BYTES = 4096;
/** The words of a band in a batch's shapes: its format's index in TEXTURE_BLOCK_FORMATS, width, height, channels. */
export const SHAPE_WORDS = 4;
/** A band's channels word: 0 for 'rgba', 1 for 'rg'. */
export const SHAPE_CHANNELS = ['rgba', 'rg'] as const;

export interface BuildRequest {
  readonly zorzaPack: number;
  readonly type: 'build';
  readonly id: number;
  readonly inputs: readonly PackInput[];
  readonly options: BuildOptions;
  readonly bandTexels: number;
}

/** Encode a batch: its bands' shapes and their texels, one band after the other. */
export interface EncodeRequest {
  readonly zorzaPack: number;
  readonly type: 'encode';
  readonly id: number;
  readonly shapes: Uint32Array;
  readonly rgba: Uint8Array;
}

/** Encode batch `batch` (its place in the build's batch order) again, on the builder, from its textures' jobs. */
export interface RedoRequest {
  readonly zorzaPack: number;
  readonly type: 'redo';
  readonly id: number;
  /** The id of the build request. */
  readonly build: number;
  readonly batch: number;
}

export interface FinishRequest {
  readonly zorzaPack: number;
  readonly type: 'finish';
  readonly id: number;
  readonly build: number;
  /** Every batch's blocks, in batch order. */
  readonly blocks: readonly Uint8Array[];
}

export interface CloseRequest {
  readonly zorzaPack: number;
  readonly type: 'close';
}

/**
 * A batch, as a batches message sends it and an encode request takes it: its bands' shapes, SHAPE_WORDS a band, and
 * their RGBA8 texels, one band after the other, each band whole block rows of a level, top to bottom (bandRows).
 */
export interface BatchMessage {
  readonly shapes: Uint32Array;
  readonly rgba: Uint8Array;
}

export type PackReply =
  | { readonly zorzaPack: number; readonly type: 'batches'; readonly id: number; readonly batches: readonly BatchMessage[] }
  | { readonly zorzaPack: number; readonly type: 'prepared'; readonly id: number }
  | { readonly zorzaPack: number; readonly type: 'blocks'; readonly id: number; readonly blocks: Uint8Array }
  | { readonly zorzaPack: number; readonly type: 'result'; readonly id: number } & PackResult
  | { readonly zorzaPack: number; readonly type: 'error'; readonly id: number; readonly kind: ErrorKind; readonly message: string };

/** A GlbError, a PackError (either arrives as itself), or anything else (the port failed). */
export type ErrorKind = 'glb' | 'pack' | 'other';

/** Rows of texels in every band of a level but its last: whole block rows, about `bandTexels` texels, at least one. */
export function bandRows(format: TextureBlockFormat, width: number, bandTexels: number): number {
  const bh = BLOCK_FORMAT_INFO[format].blockHeight;
  return Math.max(1, Math.floor(bandTexels / (width * bh))) * bh;
}

/** The number of bands of a level `height` texels tall whose bands are `rows` texels tall. */
export function bandCount(height: number, rows: number): number {
  return Math.ceil(height / rows);
}

/** The bytes of the blocks of a band `width` × `height` texels of `format`. */
export function bandBlockBytes(format: TextureBlockFormat, width: number, height: number): number {
  return textureLevelBytes(format, width, height);
}

/** The shape of a band: its level's format and channels, its width and its rows. */
export interface BandShape {
  readonly format: TextureBlockFormat;
  readonly width: number;
  readonly height: number;
  readonly channels: 'rgba' | 'rg';
}

/** `bands` as a batch's shapes (SHAPE_WORDS a band). */
export function shapeWords(bands: readonly BandShape[]): Uint32Array<ArrayBuffer> {
  const words = new Uint32Array(bands.length * SHAPE_WORDS);
  bands.forEach(({ format, width, height, channels }, i) => {
    words.set([TEXTURE_BLOCK_FORMATS.indexOf(format), width, height, channels === 'rg' ? 1 : 0], i * SHAPE_WORDS);
  });
  return words;
}

/** Band `i` of a batch's shapes, or null when it names no block format, no channels or no size the packer cuts. */
export function bandAt(shapes: Uint32Array, i: number): BandShape | null {
  const at = i * SHAPE_WORDS, format = TEXTURE_BLOCK_FORMATS[shapes[at]], width = shapes[at + 1], height = shapes[at + 2];
  const channels = SHAPE_CHANNELS[shapes[at + 3]];
  return isJobShape(format, width, height, channels) ? { format, width, height, channels } : null;
}

/**
 * The texels and the bytes of the blocks of a batch's bands, or null when its shapes are no whole number of bands, none,
 * or a band no level the packer cuts could have. `words` is the length of `shapes`, as the caller read it. With
 * `bandTexels`, also null for a batch no builder cutting bands of that many texels makes (worker.ts build): a band taller
 * than bandRows, or, in a batch of several bands, a band of MIN_BATCH_TEXELS texels or more or one after the bands
 * before it reached MIN_BATCH_TEXELS. A batch of several bands therefore stops before MIN_BATCH_TEXELS of them.
 */
export function batchSize(
  shapes: Uint32Array, words = shapes.length, bandTexels?: number,
): { readonly bands: number; readonly texels: number; readonly bytes: number } | null {
  const bands = words / SHAPE_WORDS;
  if (bands < 1 || !Number.isInteger(bands)) return null;
  let texels = 0, bytes = 0;
  for (let i = 0; i < bands; i++) {
    const band = bandAt(shapes, i);
    if (band === null) return null;
    const n = band.width * band.height;
    if (bandTexels !== undefined && (band.height > bandRows(band.format, band.width, bandTexels) ||
        (bands > 1 && (n >= MIN_BATCH_TEXELS || texels >= MIN_BATCH_TEXELS)))) return null;
    texels += n;
    bytes += bandBlockBytes(band.format, band.width, band.height);
  }
  return { bands, texels, bytes };
}

/** Whether `format` names a block format the packer encodes, and the sides a level the packer cuts. */
export function isJobShape(format: unknown, width: unknown, height: unknown, channels: unknown): format is TextureBlockFormat {
  return typeof format === 'string' && Object.hasOwn(BLOCK_FORMAT_INFO, format) &&
    Number.isSafeInteger(width) && Number.isSafeInteger(height) &&
    (width as number) >= 1 && (height as number) >= 1 && (width as number) <= MAX_PNG_SIDE && (height as number) <= MAX_PNG_SIDE &&
    (width as number) * (height as number) <= MAX_PNG_TEXELS && (channels === 'rgba' || channels === 'rg');
}

// The built-in accessors of typed arrays and ArrayBuffers, taken when this module loads. A port in the calling thread
// hands over its objects as they are, and an array there may carry own properties that shadow these (a length, a
// byteLength or a buffer of its own) or only inherit from a typed array's prototype; read through these, it is what
// it is. A structured clone never carries such properties.
const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (target: object, key: PropertyKey): ((this: unknown) => unknown) | undefined => Object.getOwnPropertyDescriptor(target, key)?.get;
const arrayKind = getter(TYPED_ARRAY, Symbol.toStringTag)!, arrayLength = getter(TYPED_ARRAY, 'length')!;
const arrayBuffer = getter(TYPED_ARRAY, 'buffer')!, arrayOffset = getter(TYPED_ARRAY, 'byteOffset')!, arrayBytes = getter(TYPED_ARRAY, 'byteLength')!;
const bufferBytes = getter(ArrayBuffer.prototype, 'byteLength')!, bufferResizable = getter(ArrayBuffer.prototype, 'resizable');
const apply = Reflect.apply;

/** A typed array as the built-in accessors read it: its ArrayBuffer, where its bytes start there, its elements and bytes. */
export interface ArrayView {
  readonly buffer: ArrayBuffer;
  readonly offset: number;
  readonly length: number;
  readonly bytes: number;
}

/**
 * `value` read through the built-in accessors when it is a `kind` (of that class or a subclass) on an ArrayBuffer of
 * fixed length; null for anything else: another kind, an object that only inherits from one, a SharedArrayBuffer or a
 * resizable ArrayBuffer under it.
 */
export function viewOf(value: unknown, kind: 'Uint8Array' | 'Uint32Array'): ArrayView | null {
  if (typeof value !== 'object' || value === null) return null;
  try {
    // Undefined for anything without a typed array's internal slots, whatever its prototype says.
    if (apply(arrayKind, value, []) !== kind) return null;
    const buffer = apply(arrayBuffer, value, []) as ArrayBuffer;
    // Throws for a SharedArrayBuffer.
    apply(bufferBytes, buffer, []);
    if (bufferResizable !== undefined && apply(bufferResizable, buffer, []) !== false) return null;
    return { buffer, offset: apply(arrayOffset, value, []) as number, length: apply(arrayLength, value, []) as number, bytes: apply(arrayBytes, value, []) as number };
  } catch {
    return null;
  }
}

/** `value` read as viewOf reads it, when it is the whole of its ArrayBuffer: what may be moved. Null otherwise. */
export function wholeView(value: unknown, kind: 'Uint8Array' | 'Uint32Array'): ArrayView | null {
  const view = viewOf(value, kind);
  return view !== null && view.offset === 0 && view.bytes === (apply(bufferBytes, view.buffer, []) as number) ? view : null;
}

/** `bytes`, or a copy of them when they share their buffer: what a reply may move. */
export function ownBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength) return bytes as Uint8Array<ArrayBuffer>;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

/** Whether `value` is an object a message field may be read from. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
