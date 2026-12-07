// The checks and pixel conversion of a custom environment's source (RFC 23, decision 3), shared by the WebGPU bake
// (environment-bake.ts) and the WebGL 2 one (gl/environment-bake.ts): one module without WGSL, so both reject the same
// sources with the same messages and upload the same half floats.

import { fail } from '../core/assert.ts';
import { toHalf } from '../gpu/resources.ts';
import { cubeDirection, texelSolidAngle } from './environment.ts';
import type { EnvironmentImage, EnvironmentOptions, EnvironmentSource } from './environments.ts';

/** A checked source: its images (one, or six faces), their size, and whether they are linear floats or sRGB bytes. */
export interface CheckedEnvironmentSource {
  readonly images: readonly EnvironmentImage[];
  readonly width: number;
  readonly height: number;
  readonly isCube: boolean;
  /** Float32 RGB linear radiance (uploaded as half floats); else sRGB RGBA bytes. */
  readonly float: boolean;
  /** Texels a cube face of the source has (a face's width, or the panorama's quarter width or half height). */
  readonly texelsPerFace: number;
}

/** The options createEnvironment takes, checked: size, rotation and the radiance cap. */
export function checkEnvironmentOptions(options: EnvironmentOptions, defaultSize: number): { size: number; rotation: number; maxRadiance: number } {
  const { size = defaultSize, rotation = 0, maxRadiance = 65504 } = options;
  if (!Number.isInteger(size) || size < 16 || size > 256 || (size & (size - 1)) !== 0) {
    fail('createEnvironment: size must be a power of two from 16 to 256');
  }
  if (!Number.isFinite(rotation)) fail('createEnvironment: rotation must be finite');
  if (!Number.isFinite(maxRadiance) || maxRadiance <= 0 || maxRadiance > 65504) {
    fail('createEnvironment: maxRadiance must be greater than 0 and at most 65504');
  }
  return { size, rotation, maxRadiance };
}

function isFloat(image: EnvironmentImage): boolean {
  if (image.data instanceof Float32Array) return true;
  if (image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray) return false;
  return fail('createEnvironment: expected Float32 RGB or Uint8 sRGB RGBA pixels');
}

/** Checks a source against the device's texture side `limit`; fails naming the first problem. */
export function checkEnvironmentSource(source: EnvironmentSource, limit: number): CheckedEnvironmentSource {
  if (source === null || typeof source !== 'object') fail('createEnvironment: expected an image or six cube faces');
  const isCube = 'faces' in source;
  const images: readonly EnvironmentImage[] = isCube ? source.faces : [source];
  if (!Array.isArray(images) || images.length !== (isCube ? 6 : 1)) {
    fail('createEnvironment: expected six cube faces in +X, -X, +Y, -Y, +Z, -Z order');
  }
  for (const image of images) if (image === null || typeof image !== 'object') fail('createEnvironment: missing source image');
  const { width, height } = images[0];
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > limit || height > limit) {
    fail(`createEnvironment: source dimensions must be integers from 1 to ${limit}`);
  }
  if (isCube && width !== height) fail('createEnvironment: cubemap faces must be square');
  const float = isFloat(images[0]);
  for (const image of images) {
    if (image.width !== width || image.height !== height) fail('createEnvironment: cubemap faces must have the same size');
    if (isFloat(image) !== float) fail('createEnvironment: cubemap faces must have the same pixel format');
    if (image.data.length !== width * height * (float ? 3 : 4)) fail('createEnvironment: pixel data length does not match the image dimensions');
  }
  return { images, width, height, isCube, float, texelsPerFace: isCube ? width : Math.max(width / 4, height / 2) };
}

/** Linear float RGB as RGBA half floats (alpha 1), each channel capped at `maxRadiance`; fails on a bad value. */
export function halfPixels(source: Float32Array, maxRadiance: number): Uint16Array {
  const result = new Uint16Array(source.length / 3 * 4);
  for (let src = 0, dst = 0; src < source.length; src += 3, dst += 4) {
    for (let c = 0; c < 3; c++) {
      const value = source[src + c];
      if (!Number.isFinite(value) || value < 0) fail(`createEnvironment: invalid linear radiance at channel ${src + c}`);
      result[dst + c] = toHalf(Math.min(value, maxRadiance));
    }
    result[dst + 3] = 0x3c00; // 1 in binary16
  }
  return result;
}

const grids = new Map<number, Float32Array>();

/**
 * Per texel of a `size`² grid on each of the six faces, face by face: its centre direction (xyz) and solid angle (w),
 * the prefilter's integration grid (shaders/environment.wgsl.ts integrateGrid). Made once per size.
 */
export function gridDirections(size: number): Float32Array {
  const known = grids.get(size);
  if (known !== undefined) return known;
  const data = new Float32Array(6 * size * size * 4);
  const dir = new Float64Array(3);
  for (let face = 0, i = 0; face < 6; face++) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++, i += 4) {
        cubeDirection(dir, face, (x + 0.5) * 2 / size - 1, (y + 0.5) * 2 / size - 1);
        data.set(dir, i);
        data[i + 3] = texelSolidAngle(size, x, y);
      }
    }
  }
  grids.set(size, data);
  return data;
}
