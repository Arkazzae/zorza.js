// The messages between the pack workers' client (workers.ts, zorzajs/pack) and a pack worker (worker.ts,
// zorzajs/pack/worker), and the band geometry both sides compute on their own.
//
// One port, the builder, runs a build's first part: it answers a build request with a jobs message per texture (the
// texture's encode jobs, each level cut into bands of whole block rows, every band its own transferred buffer), then a
// prepared message. The client queues the bands and hands each to whichever port is free, the builder's among them, in
// an encode request; each answers with the band's blocks. A band whose port failed goes back to the builder in a redo
// request: it makes the texture's jobs again (they are the same) and encodes that band itself. When every band's
// blocks are in, a finish request takes them to the builder in band order, and it answers with the pack. Each port
// holds at most one request at a time, and every reply names its request's id.

import type { TextureBlockFormat } from '../asset/pack-format.ts';
import { BLOCK_FORMAT_INFO, textureLevelBytes } from '../asset/texture-variant-formats.ts';
import type { BuildOptions, PackInput, PackResult } from './build.ts';
import { MAX_PNG_SIDE, MAX_PNG_TEXELS } from './png-pixels.ts';

/** Raised when a message changes shape; a port on another version answers with a malformed reply. */
export const PACK_PROTOCOL = 1;

/** Texels a band holds at most, unless one block row of its level is wider (PackWorkersOptions.bandTexels). */
export const DEFAULT_BAND_TEXELS = 65_536;
/** The largest bandTexels: an image the packer decodes, whole. */
export const MAX_BAND_TEXELS = MAX_PNG_TEXELS;
/** Jobs a texture may have: three families of up to three formats each, every level of a 16,384-texel side. */
export const MAX_TEXTURE_JOBS = 3 * 3 * 15;
/**
 * What a band and a texture's jobs message cost the client beyond the bands' pixels and blocks, against the bound of a
 * build's working memory (the sum of the inputs' budgets). Small enough that what a builder sends of an image never
 * costs more than the image's own budget charge (budget.ts chargeVariants: 8 bytes, and 48 a format, for each texel of
 * level 0), a 1 × 1 image's included; large enough that a builder cannot keep the client busy with messages that cost
 * nothing.
 */
export const BAND_OVERHEAD_BYTES = 8;
export const TEXTURE_OVERHEAD_BYTES = 16;

export interface BuildRequest {
  readonly zorzaPack: number;
  readonly type: 'build';
  readonly id: number;
  readonly inputs: readonly PackInput[];
  readonly options: BuildOptions;
  readonly bandTexels: number;
}

export interface EncodeRequest {
  readonly zorzaPack: number;
  readonly type: 'encode';
  readonly id: number;
  readonly format: string;
  readonly width: number;
  readonly height: number;
  readonly channels: 'rgba' | 'rg';
  readonly rgba: Uint8Array;
}

/** Encode band `band` (its place in the build's band order) again, on the builder, from the texture's jobs. */
export interface RedoRequest {
  readonly zorzaPack: number;
  readonly type: 'redo';
  readonly id: number;
  /** The id of the build request. */
  readonly build: number;
  readonly band: number;
}

export interface FinishRequest {
  readonly zorzaPack: number;
  readonly type: 'finish';
  readonly id: number;
  readonly build: number;
  /** Every band's blocks, in band order. */
  readonly blocks: readonly Uint8Array[];
}

export interface CloseRequest {
  readonly zorzaPack: number;
  readonly type: 'close';
}

/** The jobs of one texture's levels, as a jobs message sends them. */
export interface JobMessage {
  readonly format: TextureBlockFormat;
  readonly width: number;
  readonly height: number;
  readonly channels: 'rgba' | 'rg';
  /** The level's RGBA8 texels cut into bands, top to bottom (bandRows). */
  readonly bands: readonly Uint8Array[];
}

export type PackReply =
  | { readonly zorzaPack: number; readonly type: 'jobs'; readonly id: number; readonly texture: number; readonly jobs: readonly JobMessage[] }
  | { readonly zorzaPack: number; readonly type: 'prepared'; readonly id: number; readonly textures: number }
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

/** Whether `format` names a block format the packer encodes, and the sides a level the packer cuts. */
export function isJobShape(format: unknown, width: unknown, height: unknown, channels: unknown): format is TextureBlockFormat {
  return typeof format === 'string' && Object.hasOwn(BLOCK_FORMAT_INFO, format) &&
    Number.isSafeInteger(width) && Number.isSafeInteger(height) &&
    (width as number) >= 1 && (height as number) >= 1 && (width as number) <= MAX_PNG_SIDE && (height as number) <= MAX_PNG_SIDE &&
    (width as number) * (height as number) <= MAX_PNG_TEXELS && (channels === 'rgba' || channels === 'rg');
}

/** Whether `value` is a Uint8Array that is the whole of its own ArrayBuffer, `length` bytes long: what may be moved. */
export function isOwnBytes(value: unknown, length: number): value is Uint8Array<ArrayBuffer> {
  return value instanceof Uint8Array && value.buffer instanceof ArrayBuffer && value.byteOffset === 0 &&
    value.byteLength === length && value.buffer.byteLength === length;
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
