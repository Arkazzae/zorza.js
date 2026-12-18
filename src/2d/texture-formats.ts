import { fail } from '../core/assert.ts';

export type TextureFormat2D = 'rgba8' | 'r8' | 'rg8' | 'r16uint' | 'r32float';
export type Pixels2D = Uint8Array | Uint8ClampedArray | Uint16Array | Float32Array;

export interface TextureFormatInfo2D {
  readonly bytesPerTexel: number;
  readonly bytesPerElement: number;
  readonly gpu: GPUTextureFormat;
  readonly internal: 'SRGB8_ALPHA8' | 'R8' | 'RG8' | 'R16UI' | 'R32F';
  readonly external: 'RGBA' | 'RED' | 'RG' | 'RED_INTEGER';
  readonly element: 'UNSIGNED_BYTE' | 'UNSIGNED_SHORT' | 'FLOAT';
}

function pixelFormat(
  bytesPerTexel: number, gpu: TextureFormatInfo2D['gpu'], internal: TextureFormatInfo2D['internal'],
  external: TextureFormatInfo2D['external'], element: TextureFormatInfo2D['element'] = 'UNSIGNED_BYTE', bytesPerElement = 1,
): TextureFormatInfo2D {
  return { bytesPerTexel, bytesPerElement, gpu, internal, external, element };
}

const formats: Readonly<Record<TextureFormat2D, TextureFormatInfo2D>> = {
  rgba8: pixelFormat(4, 'rgba8unorm-srgb', 'SRGB8_ALPHA8', 'RGBA'),
  r8: pixelFormat(1, 'r8unorm', 'R8', 'RED'),
  rg8: pixelFormat(2, 'rg8unorm', 'RG8', 'RG'),
  r16uint: pixelFormat(2, 'r16uint', 'R16UI', 'RED_INTEGER', 'UNSIGNED_SHORT', 2),
  r32float: pixelFormat(4, 'r32float', 'R32F', 'RED', 'FLOAT', 4),
};

/** All data formats are core formats on both backends. */
export const textureFormats2D: Readonly<Record<TextureFormat2D, boolean>> = Object.freeze({
  rgba8: true, r8: true, rg8: true, r16uint: true, r32float: true,
});

export function textureFormatInfo(format: TextureFormat2D): TextureFormatInfo2D {
  if (!Object.hasOwn(formats, format)) fail('2D texture: unsupported format');
  return formats[format];
}

export function linearFilter(filter = 'nearest', format: TextureFormat2D = 'rgba8'): boolean {
  if (filter === 'nearest') return false;
  if (filter !== 'linear') fail("2D texture: filter must be 'nearest' or 'linear'");
  if (format !== 'rgba8') fail("2D texture: linear filtering requires 'rgba8'");
  return true;
}

function matchingPixels(data: Pixels2D, format: TextureFormat2D): boolean {
  if (format === 'r16uint') return data instanceof Uint16Array;
  if (format === 'r32float') return data instanceof Float32Array;
  return data instanceof Uint8Array || data instanceof Uint8ClampedArray;
}

export function checkTexturePixels(data: Pixels2D, width: number, height: number, format: TextureFormat2D): void {
  if (!matchingPixels(data, format) || data.byteLength !== width * height * formats[format].bytesPerTexel) {
    fail('2D texture: expected tightly packed pixels of the texture format for the full texture');
  }
}

export function checkTexturePixelLayout(
  data: Pixels2D, width: number, height: number, format: TextureFormat2D, stride: number, offset: number,
): void {
  const { bytesPerTexel, bytesPerElement } = formats[format], row = width * bytesPerTexel;
  if (!matchingPixels(data, format) || !Number.isSafeInteger(offset) || offset < 0 ||
    !Number.isInteger(stride) || stride < row || stride > 0xffffffff ||
    offset % bytesPerElement !== 0 || stride % bytesPerElement !== 0 ||
    offset + stride * (height - 1) + row > data.byteLength) {
    fail('2D texture: region exceeds its source layout or pixel element alignment');
  }
}
