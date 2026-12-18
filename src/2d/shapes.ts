import { fail } from '../core/assert.ts';
import { F32_LIMIT, finite32 } from './camera.ts';
import type { Color2D, Texture2D, TextureRecord } from './scene.ts';

export type BlendMode2D = 'alpha' | 'add' | 'multiply';
export type ShapeCap2D = 'butt' | 'square' | 'round';

export interface ShapeBatchOptions2D {
  capacity: number;
  /** Higher layers draw later. Equal layers draw in declaration order. @default 0 */
  layer?: number;
  /** A blend mode declared on the scene. @default 'alpha' */
  blend?: BlendMode2D;
  /** Disable fractional edge coverage for pixel art. @default false */
  crisp?: boolean;
}

export interface ShapeStyle2D {
  /** Linear RGBA components from 0 to 1. @default [1, 1, 1, 1] */
  color?: Color2D;
  /** Stroke width in world units, or one physical pixel at any zoom. Defaults to 1. @default 1 */
  width?: number | 'hairline';
  /** End shape for segments. Defaults to 'butt'. @default 'butt' */
  cap?: ShapeCap2D;
  /** Nonnegative glow strength. Positive values need scene emission. @default 0 */
  emission?: number;
}

export interface ShapeBatch2D {
  readonly capacity: number;
  readonly layer: number;
  readonly blend: BlendMode2D;
  readonly count: number;
  /** Number of pushes past capacity since the last clear. */
  readonly dropped: number;
  clear(): void;
  segment(x0: number, y0: number, x1: number, y1: number, style?: ShapeStyle2D): boolean;
  /** Push packed (x0, y0, x1, y1) segments, returning the accepted count. */
  segments(data: Float32Array | Float64Array, count: number, style?: ShapeStyle2D, flipY?: boolean): number;
  /** Push packed (x0, y0, x1, y1) arrows with a shared style and head length. */
  arrows(data: Float32Array | Float64Array, count: number, style?: ShapeStyle2D, headLength?: number, flipY?: boolean): number;
  /** Omit head length to use three times the stroke width. */
  arrow(x0: number, y0: number, x1: number, y1: number, style?: ShapeStyle2D, headLength?: number): boolean;
  circle(x: number, y: number, radius: number, style?: ShapeStyle2D): boolean;
  ring(x: number, y: number, radius: number, style?: ShapeStyle2D): boolean;
  rect(x: number, y: number, width: number, height: number, style?: ShapeStyle2D): boolean;
}

export const SHAPE_FLOATS = 12;
export const SHAPE_BYTES = SHAPE_FLOATS * 4;

const BUTT = 0, SQUARE = 1, ROUND = 2, ARROW = 3, CIRCLE = 4, RING = 5, RECT = 6, CRISP = 8;
const WHITE: Color2D = [1, 1, 1, 1];

export function blendCode(mode: BlendMode2D): number {
  switch (mode) {
    case 'alpha': return 0;
    case 'add': return 1;
    case 'multiply': return 2;
    default: return fail('2D blend: expected alpha, add or multiply');
  }
}

function capCode(cap: ShapeCap2D | undefined): number {
  switch (cap) {
    case undefined:
    case 'butt': return BUTT;
    case 'square': return SQUARE;
    case 'round': return ROUND;
    default: return fail('2D shape cap: expected butt, square or round');
  }
}

// Positive once rounded to float32: what rounds to zero lies at or under 2^-150.
function extent(value: number): boolean {
  return value > 2 ** -150 && value < F32_LIMIT;
}

function checkBounds(x0: number, y0: number, x1: number, y1: number, margin: number): void {
  if (!(Math.abs(x0) + Math.abs(x1) + margin < F32_LIMIT && Math.abs(y0) + Math.abs(y1) + margin < F32_LIMIT)) {
    fail('2D shape: expected finite coordinates and extent');
  }
}

function stroke(style: ShapeStyle2D | undefined): number {
  const width = style?.width ?? 1;
  if (width === 'hairline') return 0;
  if (!extent(width)) fail('2D shape: expected a positive stroke width or hairline');
  return width;
}

/**
 * Shapes drawn each frame: segments, arrows, circles, rings and rectangles, written again after `clear()`. Give the
 * result to one scene's `shapes` option. Imported beside the engine, so a game without shapes downloads none of this.
 */
export function createShapes(options: ShapeBatchOptions2D): ShapeBatch2D {
  return new ShapeBatch(options);
}

/** Fixed CPU storage for the batch's instance stream. */
export class ShapeBatch implements ShapeBatch2D {
  readonly capacity: number;
  readonly layer: number;
  readonly blend: BlendMode2D;
  readonly code: number;
  readonly records: Float32Array<ArrayBuffer>;
  /** @internal */
  declare triangles?: import('./mesh.ts').TriangleBatch;
  #count = 0;
  #dropped = 0;
  #crisp: number;
  #emissionAllowed = false;
  #adopted = false;
  #destroyed = false;
  #dirty = true;

  constructor(options: ShapeBatchOptions2D) {
    const { capacity, layer = 0, blend = 'alpha', crisp = false } = options;
    if (!Number.isSafeInteger(capacity) || capacity < 0 || capacity > Math.floor(0x7fff_ffff / SHAPE_BYTES)) {
      fail('2D shape capacity: expected a non-negative integer within the buffer limit');
    }
    if ((layer | 0) !== layer) fail('2D layer: expected a signed 32-bit integer');
    this.code = blendCode(blend);
    this.capacity = capacity;
    this.layer = layer;
    this.blend = blend;
    this.#crisp = crisp ? CRISP : 0;
    this.records = new Float32Array(capacity * SHAPE_FLOATS);
  }

  /** Validate all batches together before any is adopted. Only createShapes brings this code into a game. */
  stream<B, M>(input: readonly (ShapeBatch2D | import('./mesh.ts').Mesh2D)[], renderer: {
    white: TextureRecord; maxBufferBytes: number; createQuadBuffer(mem: M, bytes: number): B;
  }, mem: M, lookup: ReadonlyMap<Texture2D, TextureRecord>) {
    const batches = Object.freeze(input.slice() as ShapeBatch[]), offsets = new Uint32Array(batches.length);
    let bytes = 0, blends = 0;
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      if (!(batch instanceof ShapeBatch) || batch.adopted || batches.indexOf(batch) !== i) {
        fail('2D scene: shapes must be distinct batches from createShapes, each drawn by one scene');
      }
      offsets[i] = bytes;
      bytes += batch.capacity * SHAPE_BYTES;
      if (bytes > Math.min(renderer.maxBufferBytes, 0x7fff_ffff)) fail('2D shape batches exceed the buffer limit');
      // Bits 0–2 are shape blends. Bit 9 becomes ledger bit 27, after the texture batching bits.
      if (batch.triangles) {
        batch.triangles.validate(lookup, renderer.white, renderer.maxBufferBytes);
        blends |= 1 << 9;
      } else blends |= 1 << batch.code;
    }
    return {
      batches, offsets, blends, buffer: renderer.createQuadBuffer(mem, Math.max(4, bytes)),
      adopt(emission: boolean) { for (const batch of batches) batch.adopt(emission); },
      uses(texture: TextureRecord) {
        for (let i = 0; i < batches.length; i++) if (batches[i].triangles?.source === texture) return true;
        return false;
      },
      close() { for (const batch of batches) batch.close(); },
    };
  }

  get count(): number { return this.#count; }
  get dropped(): number { return this.#dropped; }
  get dirty(): boolean { return this.#dirty; }

  /** Called after copying the records to the backend's buffer. */
  uploaded(): void { this.#dirty = false; }

  /** Internal: the scene that draws the batch takes it, once; emission is allowed when that scene declared it. */
  get adopted(): boolean { return this.#adopted; }
  adopt(emission: boolean): void {
    this.#adopted = true;
    this.#emissionAllowed = emission;
  }

  /** The scene owns the batch and invalidates it on destruction. */
  close(): void { this.#destroyed = true; }

  #checkOpen(): void {
    if (this.#destroyed) fail('2D shape batch belongs to a destroyed scene');
  }

  clear(): void {
    this.#checkOpen();
    if (this.#count > 0) this.#dirty = true;
    this.#count = 0;
    this.#dropped = 0;
  }

  readonly #one = new Float64Array(4);

  #append(x0: number, y0: number, x1: number, y1: number, kind: number, width: number, style?: ShapeStyle2D, headLength?: number): boolean {
    const data = this.#one;
    data[0] = x0; data[1] = y0; data[2] = x1; data[3] = y1;
    return this.#write(data, 1, style, kind, width, false, headLength) !== 0;
  }

  segment(x0: number, y0: number, x1: number, y1: number, style?: ShapeStyle2D): boolean {
    return this.#append(x0, y0, x1, y1, capCode(style?.cap), stroke(style), style);
  }

  segments(data: Float32Array | Float64Array, count: number, style?: ShapeStyle2D, flipY?: boolean): number {
    return this.#packed(data, count, style, flipY, false);
  }

  arrows(data: Float32Array | Float64Array, count: number, style?: ShapeStyle2D, headLength?: number, flipY?: boolean): number {
    return this.#packed(data, count, style, flipY, true, headLength);
  }

  #packed(data: Float32Array | Float64Array, count: number, style: ShapeStyle2D | undefined, flipY: boolean | undefined,
    arrows: boolean, headLength?: number): number {
    if (!Number.isInteger(count) || count < 0 || count * 4 > data.length) {
      if (arrows) fail('2D packed arrows: count exceeds the coordinate buffer');
      fail('2D packed segments: count exceeds the coordinate buffer');
    }
    return this.#write(data, count, style, arrows ? ARROW : capCode(style?.cap), stroke(style), flipY, headLength);
  }

  #write(data: Float32Array | Float64Array, count: number, style: ShapeStyle2D | undefined, kind: number,
    width: number, flipY: boolean | undefined, headLength?: number): number {
    this.#checkOpen();
    const shape = kind + this.#crisp, head = headLength ?? 0;
    if (headLength !== undefined && !extent(head)) fail('2D arrow: expected a positive head length');
    const available = Math.min(count, this.capacity - this.#count);
    if (available === 0) {
      this.#dropped += count;
      return 0;
    }
    const color = style?.color ?? WHITE;
    const r = color[0], g = color[1], b = color[2], a = color[3];
    // In line: a call V8 does not inline boxes each fractional component passed to it.
    if (!(r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1 && a >= 0 && a <= 1)) {
      fail('2D shape color: expected RGBA components in [0, 1]');
    }
    const emission = style?.emission ?? 0;
    if (!finite32(emission) || emission < 0) fail('2D shape emission: expected a finite non-negative strength');
    if (emission > 0 && !this.#emissionAllowed) fail('2D scene: emission was not declared');
    const target = this.records;
    if (data.buffer === target.buffer && data.byteOffset < (this.#count + available) * SHAPE_BYTES &&
      data.byteOffset + available * 4 * data.BYTES_PER_ELEMENT > this.#count * SHAPE_BYTES) {
      fail('2D packed shapes: coordinates overlap shape storage');
    }
    const y = flipY ? -1 : 1, spread = kind === ARROW ? 3 : 1;
    // Fractional values stay in this loop and are compared in line, the bounds of segments and arrows included: a call
    // V8 does not inline boxes each fractional value passed to it. Only arrows have a head.
    for (let offset = 0; offset < available * 4; offset += 4) {
      const x0 = data[offset], y0 = data[offset + 1] * y, x1 = data[offset + 2], y1 = data[offset + 3] * y;
      const margin = width * spread + head;
      if (kind < CIRCLE && !(Math.abs(x0) + Math.abs(x1) + margin < F32_LIMIT &&
        Math.abs(y0) + Math.abs(y1) + margin < F32_LIMIT)) {
        // Not through checkBounds: V8 hoists boxing the margin for that call out of the loop, once a call.
        fail('2D shape: expected finite coordinates and extent');
      }
      const i = this.#count++ * SHAPE_FLOATS;
      target[i] = x0; target[i + 1] = y0; target[i + 2] = x1; target[i + 3] = y1;
      target[i + 4] = width; target[i + 5] = shape; target[i + 6] = head; target[i + 7] = emission;
      target[i + 8] = r; target[i + 9] = g; target[i + 10] = b; target[i + 11] = a;
      this.#dirty = true;
    }
    this.#dropped += count - available;
    return available;
  }

  arrow(x0: number, y0: number, x1: number, y1: number, style?: ShapeStyle2D, headLength?: number): boolean {
    return this.#append(x0, y0, x1, y1, ARROW, stroke(style), style, headLength);
  }

  circle(x: number, y: number, radius: number, style?: ShapeStyle2D): boolean {
    if (!extent(radius)) fail('2D circle: expected a positive radius');
    checkBounds(x, y, x, y, radius);
    return this.#append(x, y, radius, 0, CIRCLE, 0, style);
  }

  ring(x: number, y: number, radius: number, style?: ShapeStyle2D): boolean {
    const width = stroke(style);
    if (!extent(radius)) fail('2D ring: expected a positive radius');
    checkBounds(x, y, x, y, radius + width);
    return this.#append(x, y, radius, 0, RING, width, style);
  }

  rect(x: number, y: number, width: number, height: number, style?: ShapeStyle2D): boolean {
    const lineWidth = stroke(style);
    if (!extent(width) || !extent(height)) fail('2D rectangle: expected positive width and height');
    checkBounds(x, y, x + width, y + height, lineWidth);
    return this.#append(x, y, width, height, RECT, lineWidth, style);
  }
}
