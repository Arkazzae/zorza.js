// The WebGL 2 renderer's environments (RFC 23, decision 3; environments.ts on WebGPU): the default studio and the
// custom ones Engine.createEnvironment bakes (gl/environment-bake.ts, loaded with the first one, as on WebGPU), shared
// by the engine's scenes, counted while a scene uses one, and released by destroy() once none does.

import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import type { GlTexture, GpuMemory } from '../../gpu/resources.ts';
import type { Environment, EnvironmentOptions, EnvironmentSource } from '../environments.ts';
import { environmentHandle, type EnvironmentLifetime } from '../environment-handle.ts';
import type { GlStudio } from './environment.ts';

/** What a scene draws with: the specular cube, its last level, and for a custom one the BRDF table and ambient basis. */
export interface GlEnvironmentBinding {
  readonly cube: GlTexture;
  readonly maxMip: number;
  /** A custom environment (frame.post.w 1): the energy-compensated split sum with the BRDF table. */
  readonly ggx: boolean;
  readonly brdf: GlTexture | null;
  /** The ambient cube's basis from its irradiance (gl/environment.ts ambientBasisOf); null: the studio's. */
  readonly basis: Float32Array | null;
  /** Scenes using it, loading ones included. */
  users: number;
}

export interface GlEnvironmentStore {
  readonly studio: Environment;
  create(source: EnvironmentSource, options?: EnvironmentOptions): Promise<Environment>;
  /** The binding of `environment` (default the studio) for a scene, counted; fails for one not live in this engine. */
  acquire(environment?: Environment): GlEnvironmentBinding;
  /** Engine teardown: every handle reads destroyed, the bake's objects are deleted (textures go with the scope). */
  close(lost: boolean): void;
}

/**
 * The store of an engine on `record`. `floatColor`: EXT_color_buffer_float is enabled, without which nothing can be
 * baked (createEnvironment fails naming it). `defaultSize` is the tier's environmentSize.
 */
export function createGlEnvironmentStore(record: Gl, mem: GpuMemory, studio: GlStudio, defaultSize: number, floatColor: boolean): GlEnvironmentStore {
  const studioLifetime: EnvironmentLifetime = { dispose: () => fail('destroy environment: the default studio belongs to the engine') };
  const studioHandle = environmentHandle(studio.cube.width, studioLifetime);
  const studioBinding: GlEnvironmentBinding = { cube: studio.cube, maxMip: studio.maxMip, ggx: false, brdf: null, basis: null, users: 0 };
  let custom: ReturnType<typeof import('./environment-bake.ts').createCustomEnvironments> | undefined;
  return {
    studio: studioHandle,
    async create(source, options = {}) {
      if (!custom) {
        const { createCustomEnvironments } = await import('./environment-bake.ts');
        // Concurrent first requests must share one handle registry and BRDF table.
        custom ??= createCustomEnvironments(record, mem, defaultSize, floatColor);
      }
      return custom.create(source, options);
    },
    acquire(environment = studioHandle) {
      if (mem.released) fail('createScene: the engine was destroyed');
      const binding = environment === studioHandle ? studioBinding : custom?.lookup(environment);
      if (binding === undefined) fail('createScene: environment must be live and belong to this engine');
      binding.users++;
      return binding;
    },
    close(lost) {
      studioLifetime.dispose = null;
      custom?.close(lost);
    },
  };
}
