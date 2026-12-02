// Engine-owned, shared reflection and irradiance maps (RFC 23, decision 3).
import { fail } from '../core/assert.ts';
import type { MipGenerator } from '../gpu/mipmaps.ts';
import { releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import type { BakedEnvironment } from './environment-bake.ts';
import { ENV_MIPS, ENV_SIZE, type FrameResources } from './environment.ts';

export interface EnvironmentImage {
  readonly width: number;
  readonly height: number;
  /** Rows from the top. Float32 RGB is linear radiance; byte RGBA is sRGB (alpha ignored). */
  readonly data: Float32Array | Uint8Array | Uint8ClampedArray;
}

export interface EnvironmentCube {
  /** Square faces of one size and format, in WebGPU order +X, −X, +Y, −Y, +Z, −Z. */
  readonly faces: readonly [EnvironmentImage, EnvironmentImage, EnvironmentImage, EnvironmentImage, EnvironmentImage, EnvironmentImage];
}

/** An equirectangular image (+Y at the top, +X at the centre), or six cube faces. */
export type EnvironmentSource = EnvironmentImage | EnvironmentCube;

export interface EnvironmentOptions {
  /** Specular cube face size, a power of two from 16 to 256. Defaults to the engine's tier. */
  readonly size?: number;
  /** Yaw about +Y in radians, positive rotation moves +X towards −Z. Default 0. */
  readonly rotation?: number;
  /** Linear radiance cap per channel, in (0, 65504]. Default 65504. */
  readonly maxRadiance?: number;
}

export interface Environment {
  /** Base face size of the specular cube. */
  readonly size: number;
  readonly destroyed: boolean;
  /** Releases a custom environment. Throws while a scene uses it or if it is the engine's default studio. */
  destroy(): void;
}

export interface EnvironmentBinding {
  readonly specular: GPUTextureView;
  readonly irradiance: GPUTextureView;
  readonly brdf: GPUTextureView;
  readonly maxMip: number;
  readonly ggx: boolean;
  /** Includes scenes still loading. */
  users: number;
}

interface EnvironmentAsset {
  readonly binding: EnvironmentBinding;
  readonly lifetime: EnvironmentLifetime;
}

interface EnvironmentLifetime { dispose: (() => void) | null }

/** A released handle retains only this small record, never the engine or its device. */
function makeHandle(size: number, lifetime: EnvironmentLifetime): Environment {
  return Object.freeze({
    size,
    get destroyed() { return lifetime.dispose === null; },
    destroy(): void { lifetime.dispose?.(); },
  });
}

function denyStudioDestroy(): never { return fail('destroy environment: the default studio belongs to the engine'); }

export interface EnvironmentStore {
  readonly studio: Environment;
  create(source: EnvironmentSource, options?: EnvironmentOptions): Promise<Environment>;
  acquire(environment?: Environment): EnvironmentBinding;
  close(): void;
}

export function createEnvironmentStore(
  device: GPUDevice, mem: GpuMemory, frame: FrameResources, mips: MipGenerator, defaultSize: number, memoryChanged: () => void,
): EnvironmentStore {
  const live = new Map<Environment, EnvironmentAsset>();
  const studioBinding: EnvironmentBinding = {
    specular: frame.envView, irradiance: frame.irradianceView, brdf: frame.black.createView(), maxMip: ENV_MIPS - 1, ggx: false, users: 0,
  };
  const studioLifetime: EnvironmentLifetime = { dispose: denyStudioDestroy };
  const studio = makeHandle(ENV_SIZE, studioLifetime);
  let pipelines: ReturnType<typeof import('./environment-bake.ts').initEnvironmentBake> | undefined;
  let brdf: Promise<GPUTextureView> | undefined;

  return {
    studio,
    async create(source, options = {}) {
      const { size = defaultSize, rotation = 0, maxRadiance = 65504 } = options;
      if (!Number.isInteger(size) || size < 16 || size > 256 || (size & (size - 1)) !== 0) {
        fail('createEnvironment: size must be a power of two from 16 to 256');
      }
      if (!Number.isFinite(rotation)) fail('createEnvironment: rotation must be finite');
      if (!Number.isFinite(maxRadiance) || maxRadiance <= 0 || maxRadiance > 65504) {
        fail('createEnvironment: maxRadiance must be greater than 0 and at most 65504');
      }
      const baker = await import('./environment-bake.ts');
      if (mem.released) fail('createEnvironment: the engine was destroyed');
      pipelines ??= baker.initEnvironmentBake(device);
      const kernels = await pipelines;
      if (mem.released) fail('createEnvironment: the engine was destroyed');
      let textures: BakedEnvironment | undefined;
      try {
        const maps = textures = await baker.bakeEnvironment(device, mem, mips, kernels, source, size, rotation, maxRadiance);
        if (mem.released) fail('createEnvironment: the engine was destroyed');
        brdf ??= baker.bakeEnvironmentBrdf(device, mem, kernels).catch(error => { brdf = undefined; throw error; });
        const brdfView = await brdf;
        if (mem.released) fail('createEnvironment: the engine was destroyed');
        const binding: EnvironmentBinding = {
          specular: maps.specularView,
          irradiance: maps.irradianceView,
          brdf: brdfView,
          maxMip: maps.specular.mipLevelCount - 1, ggx: true, users: 0,
        };
        const lifetime: EnvironmentLifetime = { dispose: null };
        const env = makeHandle(size, lifetime);
        lifetime.dispose = (): void => {
          if (binding.users > 0) fail('destroy environment: a live or loading scene uses it');
          live.delete(env);
          lifetime.dispose = null;
          releaseTexture(mem, maps.specular);
          releaseTexture(mem, maps.irradiance);
          memoryChanged();
        };
        live.set(env, { binding, lifetime });
        return env;
      } catch (error) {
        if (textures !== undefined) {
          releaseTexture(mem, textures.specular);
          releaseTexture(mem, textures.irradiance);
        }
        throw error;
      } finally {
        memoryChanged();
      }
    },
    acquire(environment = studio) {
      if (mem.released) fail('createScene: the engine was destroyed');
      const binding = environment === studio ? studioBinding : live.get(environment)?.binding;
      if (binding === undefined) fail('createScene: environment must be live and belong to this engine');
      binding.users++;
      return binding;
    },
    close() {
      studioLifetime.dispose = null;
      for (const asset of live.values()) asset.lifetime.dispose = null;
      live.clear();
    },
  };
}
