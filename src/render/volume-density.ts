import { fail } from '../core/assert.ts';

/** @experimental */
export interface VolumeGridSize {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
}

/**
 * A region of an R8 density grid. Offsets and strides in the source are bytes.
 * @experimental
 */
export interface VolumeDensityRegion extends VolumeGridSize {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly byteOffset?: number;
  readonly bytesPerRow?: number;
  readonly bytesPerSlice?: number;
}

/** Reusable normalised copy parameters. WebGPU and WebGL count image pitches in whole rows. */
export class VolumeDensityLayout {
  x = 0;
  y = 0;
  z = 0;
  width = 0;
  height = 0;
  depth = 0;
  offset = 0;
  rowStride = 0;
  sliceStride = 0;
  rowsPerImage = 0;
  bytes = 0;

  set(size: VolumeGridSize, data: Uint8Array, region?: VolumeDensityRegion): void {
    const x = region?.x ?? 0, y = region?.y ?? 0, z = region?.z ?? 0;
    const width = region?.width ?? size.width, height = region?.height ?? size.height, depth = region?.depth ?? size.depth;
    if (!(Number.isSafeInteger(x) && Number.isSafeInteger(y) && Number.isSafeInteger(z) && x >= 0 && y >= 0 && z >= 0
      && volumeDimension(width, size.width - x) && volumeDimension(height, size.height - y) && volumeDimension(depth, size.depth - z))) {
      fail('volume density region must fit inside the grid');
    }
    const offset = region?.byteOffset ?? 0;
    const rowStride = region?.bytesPerRow ?? width;
    const sliceStride = region?.bytesPerSlice ?? rowStride * height;
    const endOfSlice = (height - 1) * rowStride + width;
    const end = offset + (depth - 1) * sliceStride + endOfSlice;
    if (!(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(rowStride) && rowStride >= width
      && Number.isSafeInteger(sliceStride) && sliceStride >= endOfSlice && end <= data.byteLength)) {
      fail('volume density source is truncated or its byte layout is invalid');
    }
    this.x = x; this.y = y; this.z = z;
    this.width = width; this.height = height; this.depth = depth;
    this.offset = offset; this.rowStride = rowStride; this.sliceStride = sliceStride;
    this.rowsPerImage = sliceStride % rowStride === 0 && sliceStride / rowStride >= height ? sliceStride / rowStride : 0;
    this.bytes = width * height * depth;
  }
}

function volumeDimension(value: number, limit: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= limit;
}

export function checkVolumeGridSize(size: VolumeGridSize, limit: number): void {
  if (!(volumeDimension(size.width, limit) && volumeDimension(size.height, limit) && volumeDimension(size.depth, limit))) {
    fail('volume grid dimensions must be positive integers within the device texture limit');
  }
}
