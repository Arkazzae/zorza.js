import { fail } from '../core/assert.ts';
import { finite32 } from './camera.ts';
import type { Color2D } from './scene.ts';

export type BlendMode2D = 'alpha' | 'add' | 'multiply';
export type ShapeCap2D = 'butt' | 'square' | 'round';

export interface ShapeBatchOptions2D {
  capacity: number;
  /** Higher layers draw later. Equal layers draw in declaration order. */
  layer?: number;
  blend?: BlendMode2D;
  /** Disable fractional edge coverage for pixel art. */
  crisp?: boolean;
}

export interface ShapeStyle2D {
  color?: Color2D;
  /** Stroke width in world units, or one physical pixel at any zoom. Defaults to 1. */
  width?: number | 'hairline';
  /** End shape for segments. Defaults to 'butt'. */
  cap?: ShapeCap2D;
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
  pushSegment(x0: number, y0: number, x1: number, y1: number, style?: ShapeStyle2D): boolean;
  /** Push packed (x0, y0, x1, y1) segments, returning the accepted count. */
  pushSegments(data: Float32Array | Float64Array, count: number, style?: ShapeStyle2D, flipY?: boolean): number;
  /** Push packed (x0, y0, x1, y1) arrows with a shared style and head length. */
  pushArrows(data: Float32Array | Float64Array, count: number, style?: ShapeStyle2D, headLength?: number, flipY?: boolean): number;
  /** Omit head length to use three times the stroke width. */
  pushArrow(x0: number, y0: number, x1: number, y1: number, style?: ShapeStyle2D, headLength?: number): boolean;
  pushCircle(x: number, y: number, radius: number, style?: ShapeStyle2D): boolean;
  pushRing(x: number, y: number, radius: number, style?: ShapeStyle2D): boolean;
  pushRect(x: number, y: number, width: number, height: number, style?: ShapeStyle2D): boolean;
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

function checkColor(r: number, g: number, b: number, a: number): void {
  if (!(r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1 && a >= 0 && a <= 1)) {
    fail('2D shape color: expected RGBA components in [0, 1]');
  }
}

function extent(value: number): boolean {
  return finite32(value) && Math.fround(value) > 0;
}

function checkBounds(x0: number, y0: number, x1: number, y1: number, margin: number): void {
  if (!finite32(Math.abs(x0) + Math.abs(x1) + margin) || !finite32(Math.abs(y0) + Math.abs(y1) + margin)) {
    fail('2D shape: expected finite coordinates and extent');
  }
}

function stroke(style: ShapeStyle2D | undefined): number {
  const width = style?.width ?? 1;
  if (width === 'hairline') return 0;
  if (!extent(width)) fail('2D shape: expected a positive stroke width or hairline');
  return width;
}

/** Fixed CPU storage for the batch's instance stream. */
export class ShapeBatch implements ShapeBatch2D {
  readonly capacity: number;
  readonly layer: number;
  readonly blend: BlendMode2D;
  readonly code: number;
  readonly records: Float32Array<ArrayBuffer>;
  #count = 0;
  #dropped = 0;
  #crisp: number;
  readonly #emissionAllowed: boolean;
  #destroyed = false;
  #dirty = true;

  constructor(options: ShapeBatchOptions2D, emissionAllowed = true) {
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
    this.#emissionAllowed = emissionAllowed;
    this.records = new Float32Array(capacity * SHAPE_FLOATS);
  }

  get count(): number { return this.#count; }
  get dropped(): number { return this.#dropped; }
  get dirty(): boolean { return this.#dirty; }

  /** Called after copying the records to the backend's buffer. */
  uploaded(): void { this.#dirty = false; }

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

  #append(x0: number, y0: number, x1: number, y1: number, kind: number, width: number, head: number, style?: ShapeStyle2D): boolean {
    this.#checkOpen();
    if (this.#count === this.capacity) {
      this.#dropped++;
      return false;
    }
    const color = style?.color ?? WHITE;
    const r = color[0], g = color[1], b = color[2], a = color[3];
    if (!(r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1 && a >= 0 && a <= 1)) {
      fail('2D shape color: expected RGBA components in [0, 1]');
    }
    const emission = style?.emission ?? 0;
    if (!finite32(emission) || emission < 0) fail('2D shape emission: expected a finite non-negative strength');
    if (emission > 0 && !this.#emissionAllowed) fail('2D scene: emission was not declared');
    const data = this.records, i = this.#count++ * SHAPE_FLOATS;
    data[i] = x0; data[i + 1] = y0; data[i + 2] = x1; data[i + 3] = y1;
    data[i + 4] = width; data[i + 5] = kind + this.#crisp; data[i + 6] = head; data[i + 7] = emission;
    data[i + 8] = r; data[i + 9] = g; data[i + 10] = b; data[i + 11] = a;
    this.#dirty = true;
    return true;
  }

  pushSegment(x0: number, y0: number, x1: number, y1: number, style?: ShapeStyle2D): boolean {
    const width = stroke(style);
    checkBounds(x0, y0, x1, y1, width);
    return this.#append(x0, y0, x1, y1, capCode(style?.cap), width, 0, style);
  }

  pushSegments(data: Float32Array | Float64Array, count: number, style?: ShapeStyle2D, flipY = false): number {
    this.#checkOpen();
    if (!Number.isInteger(count) || count < 0 || count > Math.floor(data.length / 4)) {
      fail('2D packed segments: count exceeds the coordinate buffer');
    }
    const width = stroke(style), cap = capCode(style?.cap), y = flipY ? -1 : 1;
    const available = Math.min(count, this.capacity - this.#count);
    for (let i = 0; i < available * 4; i += 4) {
      const x0 = data[i], y0 = data[i + 1] * y, x1 = data[i + 2], y1 = data[i + 3] * y;
      checkBounds(x0, y0, x1, y1, width);
      this.#append(x0, y0, x1, y1, cap, width, 0, style);
    }
    this.#dropped += count - available;
    return available;
  }

  pushArrows(data: Float32Array | Float64Array, count: number, style?: ShapeStyle2D, headLength?: number, flipY = false): number {
    this.#checkOpen();
    if (!Number.isInteger(count) || count < 0 || count > Math.floor(data.length / 4)) {
      fail('2D packed arrows: count exceeds the coordinate buffer');
    }
    const width = stroke(style), head = headLength ?? 0;
    if (headLength !== undefined && !extent(head)) fail('2D arrow: expected a positive head length');
    const margin = 3 * width + head;
    const available = Math.min(count, this.capacity - this.#count);
    if (available === 0) {
      this.#dropped += count;
      return 0;
    }
    const color = style?.color ?? WHITE;
    const r = color[0], g = color[1], b = color[2], a = color[3];
    checkColor(r, g, b, a);
    const emission = style?.emission ?? 0;
    if (!finite32(emission) || emission < 0) fail('2D shape emission: expected a finite non-negative strength');
    if (emission > 0 && !this.#emissionAllowed) fail('2D scene: emission was not declared');
    const target = this.records;
    if (data.buffer === target.buffer && data.byteOffset < (this.#count + available) * SHAPE_BYTES &&
      data.byteOffset + available * 4 * data.BYTES_PER_ELEMENT > this.#count * SHAPE_BYTES) {
      fail('2D packed arrows: coordinates overlap shape storage');
    }
    const y = flipY ? -1 : 1, shape = ARROW + this.#crisp;
    // Keep fractional coordinates in the typed-array loop to avoid boxing them at each call.
    for (let offset = 0; offset < available * 4; offset += 4) {
      const x0 = data[offset], y0 = data[offset + 1] * y, x1 = data[offset + 2], y1 = data[offset + 3] * y;
      checkBounds(x0, y0, x1, y1, margin);
      const i = this.#count++ * SHAPE_FLOATS;
      target[i] = x0; target[i + 1] = y0; target[i + 2] = x1; target[i + 3] = y1;
      target[i + 4] = width; target[i + 5] = shape; target[i + 6] = head; target[i + 7] = emission;
      target[i + 8] = r; target[i + 9] = g; target[i + 10] = b; target[i + 11] = a;
      this.#dirty = true;
    }
    this.#dropped += count - available;
    return available;
  }

  pushArrow(x0: number, y0: number, x1: number, y1: number, style?: ShapeStyle2D, headLength?: number): boolean {
    const width = stroke(style), head = headLength ?? 0;
    if (headLength !== undefined && !extent(head)) fail('2D arrow: expected a positive head length');
    checkBounds(x0, y0, x1, y1, 3 * width + head);
    return this.#append(x0, y0, x1, y1, ARROW, width, head, style);
  }

  pushCircle(x: number, y: number, radius: number, style?: ShapeStyle2D): boolean {
    if (!extent(radius)) fail('2D circle: expected a positive radius');
    checkBounds(x, y, x, y, radius);
    return this.#append(x, y, radius, 0, CIRCLE, 0, 0, style);
  }

  pushRing(x: number, y: number, radius: number, style?: ShapeStyle2D): boolean {
    const width = stroke(style);
    if (!extent(radius)) fail('2D ring: expected a positive radius');
    checkBounds(x, y, x, y, radius + width);
    return this.#append(x, y, radius, 0, RING, width, 0, style);
  }

  pushRect(x: number, y: number, width: number, height: number, style?: ShapeStyle2D): boolean {
    const lineWidth = stroke(style);
    if (!extent(width) || !extent(height)) fail('2D rectangle: expected positive width and height');
    checkBounds(x, y, x + width, y + height, lineWidth);
    return this.#append(x, y, width, height, RECT, lineWidth, 0, style);
  }
}
