// Group 0 resources other than the uniform buffers: the environment cube and
// its irradiance cube, the comparison sampler and the dummies a scene binds
// when it has no shadow atlas (shadow-maps.ts), no light clusters
// (cluster-lights.ts), no lightmaps or no probes. The default environment is
// a small procedural studio gradient, both cubes filled on the CPU at start-up.
// Custom environments are built separately by environment-bake.ts.

import { createBuffer, createTexture, toHalf, type GpuMemory } from '../gpu/resources.ts';
import { fail } from '../core/assert.ts';
import type { LightmapSetDesc } from './content-types.ts';
import { LIGHT_LAYERS } from './frame-uniforms.ts';

export const ENV_SIZE = 32;
export const ENV_MIPS = 6; // 32 … 1
/** Face size of the environment's irradiance cube (ARCHITECTURE §23, decision 2), which the ambient pass reads. */
export const IRRADIANCE_SIZE = 16;
/** Face size of the CPU cube of the radiance function the irradiance is integrated over (§23, piece A1). */
export const IRRADIANCE_SOURCE_SIZE = 32;

/** Radiance along a unit direction (linear RGB into out[0..2]). */
export type RadianceFn = (out: Float64Array, x: number, y: number, z: number) => void;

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
  /**
   * The environment's irradiance cube (ARCHITECTURE §23): IRRADIANCE_SIZE², one level, each texel E/π at its centre
   * direction (the cosine-weighted mean radiance). Read by the ambient pass of every scene, never by the forward text.
   */
  irradiance: GPUTexture;
  irradianceView: GPUTextureView;
  /** Counts refills of the environment (none yet: piece A3's env.update): a scene remakes its ambient cube when it moves. */
  envVersion: number;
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
export function studioRadiance(out: Float64Array, x: number, y: number, z: number): void {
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
    studioRadiance(c, samples[i * 3], samples[i * 3 + 1], samples[i * 3 + 2]);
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
            studioRadiance(c, dir[0], dir[1], dir[2]);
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
            else { studioRadiance(c, dir[0], dir[1], dir[2]); r = c[0]; g = c[1]; b = c[2]; }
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

/** Exact solid angle of texel (x, y) of a cube face of size S (the integral of the face's area element over it). */
export function texelSolidAngle(size: number, x: number, y: number): number {
  const x0 = (x / size) * 2 - 1, x1 = ((x + 1) / size) * 2 - 1, y0 = (y / size) * 2 - 1, y1 = ((y + 1) / size) * 2 - 1;
  return cornerArea(x0, y0) - cornerArea(x0, y1) - cornerArea(x1, y0) + cornerArea(x1, y1);
}

function cornerArea(x: number, y: number): number {
  return Math.atan2(x * y, Math.sqrt(x * x + y * y + 1));
}

/**
 * The irradiance cube of a radiance function (ARCHITECTURE §23, piece A1): RGB triples, face-major, rows top to
 * bottom, `size`² per face, each E/π at its texel's centre direction, the cosine-weighted sum of the function at the
 * texel centres of a `sourceSize`² cube, each weighted by its exact solid angle, divided by π. A uniform radiance L
 * gives L everywhere (to rounding), and so does a linear one, a + b·(d·u), give a + ⅔·b·(n·u).
 */
export function irradianceData(radiance: RadianceFn = studioRadiance, size = IRRADIANCE_SIZE, sourceSize = IRRADIANCE_SOURCE_SIZE): Float64Array {
  const n = sourceSize * sourceSize * 6;
  // Each source texel once: its direction, and its radiance × solid angle (one array per component: the loop below
  // runs 9.4 M times at the default sizes).
  const dx = new Float64Array(n), dy = new Float64Array(n), dz = new Float64Array(n);
  const wr = new Float64Array(n), wg = new Float64Array(n), wb = new Float64Array(n);
  const d = new Float64Array(3), c = new Float64Array(3);
  for (let face = 0, i = 0; face < 6; face++) {
    for (let y = 0; y < sourceSize; y++) {
      for (let x = 0; x < sourceSize; x++, i++) {
        cubeDirection(d, face, ((x + 0.5) / sourceSize) * 2 - 1, ((y + 0.5) / sourceSize) * 2 - 1);
        radiance(c, d[0], d[1], d[2]);
        const w = texelSolidAngle(sourceSize, x, y);
        dx[i] = d[0]; dy[i] = d[1]; dz[i] = d[2];
        wr[i] = c[0] * w; wg[i] = c[1] * w; wb[i] = c[2] * w;
      }
    }
  }
  const out = new Float64Array(size * size * 6 * 3);
  for (let face = 0, o = 0; face < 6; face++) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++, o += 3) {
        cubeDirection(d, face, ((x + 0.5) / size) * 2 - 1, ((y + 0.5) / size) * 2 - 1);
        const nx = d[0], ny = d[1], nz = d[2];
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < n; i++) {
          const cos = nx * dx[i] + ny * dy[i] + nz * dz[i];
          if (cos <= 0) continue;
          r += wr[i] * cos; g += wg[i] * cos; b += wb[i] * cos;
        }
        out[o] = r / Math.PI; out[o + 1] = g / Math.PI; out[o + 2] = b / Math.PI;
      }
    }
  }
  return out;
}

/** RGB triples as rgba16float texels (alpha 1), for writeTexture. */
export function halfTexels(rgb: Float64Array): Uint16Array {
  const texels = rgb.length / 3, out = new Uint16Array(texels * 4);
  const one = toHalf(1);
  for (let i = 0; i < texels; i++) {
    out[i * 4] = toHalf(rgb[i * 3]); out[i * 4 + 1] = toHalf(rgb[i * 3 + 1]); out[i * 4 + 2] = toHalf(rgb[i * 3 + 2]); out[i * 4 + 3] = one;
  }
  return out;
}

/**
 * The studio's irradiance cube as rgba16float texels: a constant of the engine, so it is computed once per page
 * (1 536 texels × 6 144 source texels: 20 ms warm, 40–70 ms on a first, cold call, on an i7-12700K) and reused by every
 * engine created after, on either renderer (the WebGL 2 one fills its scenes' ambient cubes from it on the CPU).
 */
let studioIrradiance: Uint16Array | null = null;

/** The studio's irradiance cube (irradianceData of studioRadiance) as rgba16float texels, computed on the first call. */
export function studioIrradianceTexels(): Uint16Array {
  return studioIrradiance ??= halfTexels(irradianceData());
}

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

/**
 * Checks a baked lightmap set before either renderer uploads it (one rgba16float 2D array, layer = atlas ×
 * layersPerAtlas + light layer): its counts, its data length and the device's texture size and array layers.
 * Returns the array's layer count.
 */
export function checkLightmapSet(set: LightmapSetDesc, maxSize: number, maxLayers: number): number {
  if (!(set.layersPerAtlas >= 1 && set.layersPerAtlas <= LIGHT_LAYERS)) fail(`lightmaps: layersPerAtlas must be 1–${LIGHT_LAYERS}`);
  if (!(set.atlasCount >= 1 && set.atlasCount <= 255)) fail('lightmaps: atlasCount must be 1–255');
  const { width, height } = set, layers = set.layersPerAtlas * set.atlasCount;
  if (!(Number.isInteger(width) && Number.isInteger(height) && width >= 1 && height >= 1)) fail(`lightmaps: width and height must be whole numbers of at least 1, got ${width} × ${height}`);
  if (Math.max(width, height) > maxSize) fail(`lightmaps: ${width} × ${height} is larger than this device's textures (at most ${maxSize} texels a side)`);
  if (layers > maxLayers) fail(`lightmaps: ${layers} layers (atlasCount × layersPerAtlas) are more than this device's texture arrays hold (${maxLayers})`);
  if (set.data.length !== width * height * layers * 4) fail('lightmaps: data length does not match width × height × layers × 4');
  return layers;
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
