// The compact forms of a mesh's own vertex attributes (VertexAttributeDesc.format): four unsigned normalized bytes, or
// IEEE 754 binary16 values in pairs or fours, in place of float32. Each is a WebGPU vertex format and a WebGL 2 vertex
// attribute type of the same name's meaning, and a whole number of 4-byte words, as vertex strides must be. Pure code,
// loaded by what names a compact format: hooks, the packer, the pack checks and zorzajs/geometry.
// It is in src/core because the asset, render and scene layers all read it.

import { fail } from './assert.ts';

/**
 * How a vertex attribute's values are stored. `unorm8x4`: four bytes, 0 to 1 in steps of 1/255. `float16x2`,
 * `float16x4`: two or four binary16 values. From 0.9.0.
 */
export type VertexAttributeFormat = 'float32' | 'unorm8x4' | 'float16x2' | 'float16x4';

/** How many values a compact element holds and its bytes. float32 is `size` values of 4 bytes each, so it is not listed. */
export const COMPACT_ATTRIBUTE_FORMATS = {
  unorm8x4: { components: 4, bytes: 4 },
  float16x2: { components: 2, bytes: 4 },
  float16x4: { components: 4, bytes: 8 },
} as const;

/** Why an attribute of `size` values cannot be stored as `format`, or null when it can (float32 and none always). */
export function attributeFormatProblem(format: unknown, size: number): string | null {
  if (format === undefined || format === 'float32') return null;
  if (typeof format !== 'string' || !Object.hasOwn(COMPACT_ATTRIBUTE_FORMATS, format)) {
    return `has format ${JSON.stringify(format)}, not 'float32', 'unorm8x4', 'float16x2' or 'float16x4'`;
  }
  const { components } = COMPACT_ATTRIBUTE_FORMATS[format as keyof typeof COMPACT_ATTRIBUTE_FORMATS];
  return size > components ? `has ${size} values a vertex, more than the ${components} of ${format}` : null;
}

/** The data format of a hook stream's attribute, from its WebGPU vertex format ('float32x3' is float32's). */
export function dataFormat(format: GPUVertexFormat): VertexAttributeFormat {
  return Object.hasOwn(COMPACT_ATTRIBUTE_FORMATS, format) ? format as VertexAttributeFormat : 'float32';
}

/** The bytes one vertex's value takes. `format` must be one attributeFormatProblem accepts. */
export function attributeElementBytes(size: number, format?: VertexAttributeFormat): number {
  return format === undefined || format === 'float32' ? size * 4 : COMPACT_ATTRIBUTE_FORMATS[format].bytes;
}

const F32 = new Float32Array(1), BITS = new Uint32Array(F32.buffer);

/** IEEE 754 binary16, round to nearest even; as gpu/resources.ts toHalf, which this layer cannot import. */
function toHalf(value: number): number {
  F32[0] = value;
  const x = BITS[0], sign = (x >>> 16) & 0x8000, exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff, e = exp - 112;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant = (mant | 0x800000) >>> (1 - e);
    return sign | ((mant + 0xfff + ((mant >>> 13) & 1)) >>> 13);
  }
  mant += 0xfff + ((mant >>> 13) & 1);
  if (mant & 0x800000) { mant = 0; e++; }
  return e >= 0x1f ? sign | 0x7c00 : sign | (e << 10) | (mant >>> 13);
}

function fromHalf(h: number): number {
  const sign = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  if (e === 31) return m === 0 ? sign * Infinity : NaN;
  return sign * (e === 0 ? m * 2 ** -24 : (1024 + m) * 2 ** (e - 25));
}

/** Value `c` of the element at byte `at`, as the shader reads it. */
export function readAttributeValue(view: DataView, at: number, format: VertexAttributeFormat | undefined, c: number): number {
  if (format === 'unorm8x4') return view.getUint8(at + c) / 255;
  if (format === 'float16x2' || format === 'float16x4') return fromHalf(view.getUint16(at + c * 2, true));
  return view.getFloat32(at + c * 4, true);
}

/** Writes value `c` of the element at byte `at`. unorm8x4 clamps to [0, 1]; a half past 65504 becomes infinite. */
export function writeAttributeValue(view: DataView, at: number, format: VertexAttributeFormat | undefined, c: number, value: number): void {
  if (format === 'unorm8x4') view.setUint8(at + c, Math.round(Math.min(1, Math.max(0, value)) * 255));
  else if (format === 'float16x2' || format === 'float16x4') view.setUint16(at + c * 2, toHalf(value), true);
  else view.setFloat32(at + c * 4, value, true);
}

/**
 * Little-endian float32 values, `size` a vertex, stored as `format`. A value the format cannot hold is refused, naming
 * `where`: outside [0, 1] by more than half a step for unorm8x4, past 65504 either way for the half formats.
 */
export function encodeAttribute(where: string, floats: Uint8Array, size: number, format: VertexAttributeFormat): Uint8Array {
  if (format === 'float32') return floats;
  const count = floats.byteLength / (size * 4), stride = attributeElementBytes(size, format);
  const out = new Uint8Array(count * stride);
  const from = new DataView(floats.buffer, floats.byteOffset, floats.byteLength), to = new DataView(out.buffer);
  const unorm = format === 'unorm8x4', low = unorm ? -0.5 / 255 : -65504, high = unorm ? 1 + 0.5 / 255 : 65504;
  for (let v = 0; v < count; v++) {
    for (let c = 0; c < size; c++) {
      const value = from.getFloat32((v * size + c) * 4, true);
      if (!(value >= low && value <= high)) fail(`${where}: value ${value} at vertex ${v} is outside what ${format} holds (${unorm ? '0 to 1' : '±65504'})`);
      writeAttributeValue(to, v * stride, format, c, value);
    }
  }
  return out;
}

/** An attribute as PackInput.attributes selects it: `'bend'`, or `'bounce:unorm8x4'` with the format to store it in. */
export function parseAttributeSelection(selection: string): { name: string; format?: VertexAttributeFormat } {
  const colon = String(selection).indexOf(':');
  return colon < 0 ? { name: selection } : { name: selection.slice(0, colon), format: selection.slice(colon + 1) as VertexAttributeFormat };
}
