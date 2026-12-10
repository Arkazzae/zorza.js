import { checkOpen, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { checkVolumeGridSize, VolumeDensityLayout, type VolumeDensityRegion, type VolumeGridSize } from './volume-density.ts';

export interface GpuVolumeDensity {
  readonly view: GPUTextureView;
  write(data: Uint8Array, region?: VolumeDensityRegion): number;
}

export function createGpuVolumeDensity(device: GPUDevice, memory: GpuMemory, size: VolumeGridSize): GpuVolumeDensity {
  const { width, height, depth } = size;
  const grid = { width, height, depth };
  checkVolumeGridSize(grid, device.limits.maxTextureDimension3D);
  const texture = createTexture(device, memory, {
    label: 'volume density', dimension: '3d', size: [width, height, depth], format: 'r8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const origin = { x: 0, y: 0, z: 0 }, layout: GPUTexelCopyBufferLayout = {};
  const target = { texture, origin }, extent = { width, height, depthOrArrayLayers: depth };
  const upload = new VolumeDensityLayout();
  return {
    view: texture.createView(),
    write(data, region) {
      checkOpen(memory, 'volume density');
      upload.set(grid, data, region);
      origin.x = upload.x; origin.y = upload.y; origin.z = upload.z;
      extent.width = upload.width; extent.height = upload.height;
      layout.bytesPerRow = upload.rowStride;
      layout.offset = upload.offset;
      const bytes = data as Uint8Array<ArrayBuffer>;
      if (upload.rowsPerImage > 0 || upload.depth === 1) {
        layout.rowsPerImage = upload.rowsPerImage || upload.height;
        extent.depthOrArrayLayers = upload.depth;
        device.queue.writeTexture(target, bytes, layout, extent);
      } else {
        layout.rowsPerImage = upload.height;
        extent.depthOrArrayLayers = 1;
        for (let i = 0; i < upload.depth; i++) {
          origin.z = upload.z + i;
          layout.offset = upload.offset + i * upload.sliceStride;
          device.queue.writeTexture(target, bytes, layout, extent);
        }
      }
      return upload.bytes;
    },
  };
}
