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

const formats: Readonly<Record<TextureFormat2D, TextureFormatInfo2D>> = {
  rgba8: { bytesPerTexel: 4, bytesPerElement: 1, gpu: 'rgba8unorm-srgb', internal: 'SRGB8_ALPHA8', external: 'RGBA', element: 'UNSIGNED_BYTE' },
  r8: { bytesPerTexel: 1, bytesPerElement: 1, gpu: 'r8unorm', internal: 'R8', external: 'RED', element: 'UNSIGNED_BYTE' },
  rg8: { bytesPerTexel: 2, bytesPerElement: 1, gpu: 'rg8unorm', internal: 'RG8', external: 'RG', element: 'UNSIGNED_BYTE' },
  r16uint: { bytesPerTexel: 2, bytesPerElement: 2, gpu: 'r16uint', internal: 'R16UI', external: 'RED_INTEGER', element: 'UNSIGNED_SHORT' },
  r32float: { bytesPerTexel: 4, bytesPerElement: 4, gpu: 'r32float', internal: 'R32F', external: 'RED', element: 'FLOAT' },
};

/** All data formats are core formats on both backends. */
export const textureFormats2D: Readonly<Record<TextureFormat2D, boolean>> = Object.freeze({
  rgba8: true, r8: true, rg8: true, r16uint: true, r32float: true,
});

export function textureFormatInfo(format: TextureFormat2D): TextureFormatInfo2D {
  if (!Object.hasOwn(formats, format)) fail('2D texture: unsupported format');
  return formats[format];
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
