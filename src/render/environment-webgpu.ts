// The WebGPU side of environment.ts: the frame's default environment textures, their upload, and a scene's baked
// lightmaps. Only the WebGPU renderer imports it, so a WebGL 2 start, which shares environment.ts's studio data and
// irradiance math, does not download it (tools/check-architecture.ts).

import { createBuffer, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import type { LightmapSetDesc } from '../scene-contract/content-types.ts';
import {
  ENV_MIPS, ENV_SIZE, IRRADIANCE_SIZE, buildEnvironmentData, checkLightmapSet, studioIrradianceTexels, type FrameResources,
} from './environment.ts';

/** Fills the environment cube and its irradiance cube (start-up; CPU work, so it runs while the pipelines compile). */
export function writeEnvironment(device: GPUDevice, res: FrameResources): void {
  const levels = buildEnvironmentData();
  for (let level = 0; level < ENV_MIPS; level++) {
    const size = ENV_SIZE >> level;
    device.queue.writeTexture({ texture: res.env, mipLevel: level }, levels[level], { bytesPerRow: size * 8, rowsPerImage: size }, [size, size, 6]);
  }
  const s = IRRADIANCE_SIZE;
  device.queue.writeTexture({ texture: res.irradiance }, studioIrradianceTexels(), { bytesPerRow: s * 8, rowsPerImage: s }, [s, s, 6]);
}

/** Group 0 resources; the environment cube is created empty and filled by writeEnvironment. */
export function createFrameResources(device: GPUDevice, mem: GpuMemory): FrameResources {
  const env = createTexture(device, mem, {
    label: 'environment', size: [ENV_SIZE, ENV_SIZE, 6], format: 'rgba16float', mipLevelCount: ENV_MIPS,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const shadowAtlas = createTexture(device, mem, { label: 'shadow atlas (dummy)', size: [1, 1], format: 'depth32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
  const emptyLightmaps = createTexture(device, mem, { label: 'lightmaps (empty)', size: [1, 1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const black = createTexture(device, mem, { label: 'black', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const irradiance = createTexture(device, mem, {
    label: 'environment irradiance', size: [IRRADIANCE_SIZE, IRRADIANCE_SIZE, 6], format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  // New textures are zero-initialised by WebGPU, so the dummies are black / depth 0.
  return {
    env,
    envView: env.createView({ dimension: 'cube' }),
    envSampler: device.createSampler({ label: 'env', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' }),
    shadowAtlas,
    shadowAtlasView: shadowAtlas.createView({ dimension: '2d-array' }),
    // Reverse-Z: a fragment is lit when its depth is ≥ the stored occluder depth.
    shadowSampler: device.createSampler({
      label: 'shadow', compare: 'greater-equal', magFilter: 'linear', minFilter: 'linear',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
    }),
    emptyLightmaps,
    emptyProbes: createBuffer(device, mem, 'probes (empty)', 64, GPUBufferUsage.STORAGE),
    emptyClusterGrid: createBuffer(device, mem, 'cluster grid (empty)', 64, GPUBufferUsage.STORAGE),
    emptyClusterLights: createBuffer(device, mem, 'cluster lights (empty)', 64, GPUBufferUsage.STORAGE),
    black,
    irradiance,
    irradianceView: irradiance.createView({ dimension: 'cube' }),
    envVersion: 0,
  };
}

/** Uploads a baked lightmap set as one rgba16float 2D array. */
export function uploadLightmaps(device: GPUDevice, mem: GpuMemory, set: LightmapSetDesc): GPUTexture {
  const layers = checkLightmapSet(set, device.limits.maxTextureDimension2D, device.limits.maxTextureArrayLayers);
  const texture = createTexture(device, mem, {
    label: 'lightmaps', size: [set.width, set.height, layers], format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture }, set.data, { bytesPerRow: set.width * 8, rowsPerImage: set.height }, [set.width, set.height, layers]);
  return texture;
}
