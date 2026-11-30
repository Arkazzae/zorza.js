// Group 0 resources other than the uniform buffers: the environment cube,
// the comparison sampler and the dummies a scene binds when it has no shadow
// atlas (shadow-maps.ts), no light clusters (cluster-lights.ts), no lightmaps
// or no probes. Until baked cubemaps exist the environment is a small
// procedural studio gradient.

import { createBuffer, createTexture, toHalf, type GpuMemory } from '../gpu/resources.ts';
import { fail } from '../core/assert.ts';
import type { LightmapSetDesc } from './content-types.ts';
import { LIGHT_LAYERS } from './frame-uniforms.ts';

export const ENV_SIZE = 32;
export const ENV_MIPS = 6; // 32 … 1

export interface FrameResources {
  env: GPUTexture;
  envView: GPUTextureView;
  envSampler: GPUSampler;
  /** 1×1 depth texture (depth 0: everything lit) for scenes without shadow views. */
  shadowAtlas: GPUTexture;
  /** Its 2d-array view (binding 2 is texture_depth_2d_array). */
  shadowAtlasView: GPUTextureView;
  shadowSampler: GPUSampler;
  /** Black 1×1×1 array used when a scene has no lightmaps. */
  emptyLightmaps: GPUTexture;
  /** Zeroed probe buffer (probe count 0 in the frame uniform). */
  emptyProbes: GPUBuffer;
  /** Zeroed cluster grid and light-index list (clusterDims.w = 0: flat light loop). */
  emptyClusterGrid: GPUBuffer;
  emptyClusterLights: GPUBuffer;
  /** Black 1×1 bloom stand-in for the output pass. */
  black: GPUTexture;
}

/**
 * Direction → face texel mapping of WebGPU cube maps (same as D3D/Vulkan):
 * face order +X −X +Y −Y +Z −Z, (sc, tc) in [−1, 1] with tc downwards.
 * Baked cubemaps from the asset pipeline must use the same convention.
 */
export function cubeDirection(out: Float64Array, face: number, sc: number, tc: number): void {
  let x = 0, y = 0, z = 0;
  switch (face) {
    case 0: x = 1; y = -tc; z = -sc; break;
    case 1: x = -1; y = -tc; z = sc; break;
    case 2: x = sc; y = 1; z = tc; break;
    case 3: x = sc; y = -1; z = -tc; break;
    case 4: x = sc; y = -tc; z = 1; break;
    default: x = -sc; y = -tc; z = -1; break;
  }
  const l = Math.hypot(x, y, z);
  out[0] = x / l; out[1] = y / l; out[2] = z / l;
}

/** Placeholder studio environment: dim gradient sky/ground, one cool and one warm soft highlight. */
function radiance(out: Float64Array, x: number, y: number, z: number): void {
  const up = Math.max(0, y), down = Math.max(0, -y), side = 1 - Math.abs(y);
  let r = 0.16 * up + 0.24 * side + 0.07 * down;
  let g = 0.12 * up + 0.19 * side + 0.05 * down;
  let b = 0.09 * up + 0.15 * side + 0.035 * down;
  // cool highlight towards −X, slightly up
  const w = Math.max(0, (-x * 0.92 + y * 0.2 - z * 0.33) - 0.85) / 0.15;
  r += 1.6 * w * w; g += 2.0 * w * w; b += 2.6 * w * w;
  // warm highlight towards +Z, low
  const h = Math.max(0, (z * 0.95 - y * 0.3) - 0.9) / 0.1;
  r += 2.4 * h * h; g += 1.2 * h * h; b += 0.4 * h * h;
  out[0] = r; out[1] = g; out[2] = b;
}

/**
 * CPU-prefiltered placeholder cube: level k is a cosine-power average whose
 * width grows with k, standing in for GGX prefiltering by roughness.
 */
export function buildEnvironmentData(): Uint16Array[] {
  const levels: Uint16Array[] = [];
  const dir = new Float64Array(3), c = new Float64Array(3);
  // Fixed sample set: Fibonacci sphere, with each sample's radiance evaluated once (it runs at
  // engine start-up on the main thread; per texel and sample it took most of a 0.25 s start).
  const N = 384;
  const samples = new Float64Array(N * 3), sampleRadiance = new Float64Array(N * 3);
  for (let i = 0; i < N; i++) {
    const yy = 1 - (2 * (i + 0.5)) / N, rr = Math.sqrt(1 - yy * yy), phi = i * 2.399963229728653;
    samples[i * 3] = Math.cos(phi) * rr; samples[i * 3 + 1] = yy; samples[i * 3 + 2] = Math.sin(phi) * rr;
    radiance(c, samples[i * 3], samples[i * 3 + 1], samples[i * 3 + 2]);
    sampleRadiance[i * 3] = c[0]; sampleRadiance[i * 3 + 1] = c[1]; sampleRadiance[i * 3 + 2] = c[2];
  }
  for (let level = 0; level < ENV_MIPS; level++) {
    const size = ENV_SIZE >> level;
    const data = new Uint16Array(size * size * 6 * 4);
    const power = level === 0 ? 0 : 256 / Math.pow(4, level - 1);
    // d^power by repeated squaring (power is 4^k): a few multiplies instead of Math.pow. Samples
    // whose weight would be below 1e-12 are skipped: at least one sample lies within a few degrees
    // of every direction, so they move no half-float value (the output is checked to be the same).
    const squarings = power > 0 ? Math.round(Math.log2(power)) : 0;
    const dMin = power > 0 ? Math.pow(1e-12, 1 / power) : 0;
    for (let face = 0; face < 6; face++) {
      for (let ty = 0; ty < size; ty++) {
        for (let tx = 0; tx < size; tx++) {
          cubeDirection(dir, face, ((tx + 0.5) / size) * 2 - 1, ((ty + 0.5) / size) * 2 - 1);
          let r = 0, g = 0, b = 0;
          if (power === 0) {
            radiance(c, dir[0], dir[1], dir[2]);
            r = c[0]; g = c[1]; b = c[2];
          } else {
            let wsum = 0;
            const dx = dir[0], dy = dir[1], dz = dir[2];
            for (let i = 0; i < N; i++) {
              const d = samples[i * 3] * dx + samples[i * 3 + 1] * dy + samples[i * 3 + 2] * dz;
              if (d <= dMin) continue;
              let wgt = d;
              for (let k = 0; k < squarings; k++) wgt *= wgt;
              r += sampleRadiance[i * 3] * wgt; g += sampleRadiance[i * 3 + 1] * wgt; b += sampleRadiance[i * 3 + 2] * wgt; wsum += wgt;
            }
            if (wsum > 0) { r /= wsum; g /= wsum; b /= wsum; }
            else { radiance(c, dir[0], dir[1], dir[2]); r = c[0]; g = c[1]; b = c[2]; }
          }
          const o = ((face * size + ty) * size + tx) * 4;
          data[o] = toHalf(r); data[o + 1] = toHalf(g); data[o + 2] = toHalf(b); data[o + 3] = toHalf(1);
        }
      }
    }
    levels.push(data);
  }
  return levels;
}

/** Fills the environment cube (start-up; CPU work, so it runs while the pipelines compile). */
export function writeEnvironment(device: GPUDevice, res: FrameResources): void {
  const levels = buildEnvironmentData();
  for (let level = 0; level < ENV_MIPS; level++) {
    const size = ENV_SIZE >> level;
    device.queue.writeTexture({ texture: res.env, mipLevel: level }, levels[level], { bytesPerRow: size * 8, rowsPerImage: size }, [size, size, 6]);
  }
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
  };
}

/** Uploads a baked lightmap set as one rgba16float 2D array. */
export function uploadLightmaps(device: GPUDevice, mem: GpuMemory, set: LightmapSetDesc): GPUTexture {
  const layers = set.layersPerAtlas * set.atlasCount;
  if (!(set.layersPerAtlas >= 1 && set.layersPerAtlas <= LIGHT_LAYERS)) fail(`lightmaps: layersPerAtlas must be 1–${LIGHT_LAYERS}`);
  if (!(set.atlasCount >= 1 && set.atlasCount <= 255)) fail('lightmaps: atlasCount must be 1–255');
  if (set.data.length !== set.width * set.height * layers * 4) fail('lightmaps: data length does not match width × height × layers × 4');
  const texture = createTexture(device, mem, {
    label: 'lightmaps', size: [set.width, set.height, layers], format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture }, set.data, { bytesPerRow: set.width * 8, rowsPerImage: set.height }, [set.width, set.height, layers]);
  return texture;
}
