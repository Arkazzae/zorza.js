// The WebGL 2 renderer's environments (RFC 23, decision 3; environments.ts on WebGPU): the default studio and the
// custom ones Engine.createEnvironment bakes (gl/environment-bake.ts, loaded with the first one, as on WebGPU), shared
// by the engine's scenes, counted while a scene uses one, and released by destroy() once none does.

import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import { release, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { checkEnvironmentOptions } from '../environment-source.ts';
import type { Environment, EnvironmentOptions, EnvironmentSource } from '../environments.ts';
import type { GlEnvironmentKernels } from './environment-bake.ts';
import { ambientBasisOf, type GlStudio } from './environment.ts';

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

interface Lifetime { dispose: (() => void) | null }

function handle(size: number, lifetime: Lifetime): Environment {
  return Object.freeze({
    size,
    get destroyed() { return lifetime.dispose === null; },
    destroy(): void { lifetime.dispose?.(); },
  });
}

/**
 * The store of an engine on `record`. `floatColor`: EXT_color_buffer_float is enabled, without which nothing can be
 * baked (createEnvironment fails naming it). `defaultSize` is the tier's environmentSize.
 */
export function createGlEnvironmentStore(record: Gl, mem: GpuMemory, studio: GlStudio, defaultSize: number, floatColor: boolean): GlEnvironmentStore {
  const studioLifetime: Lifetime = { dispose: () => fail('destroy environment: the default studio belongs to the engine') };
  const studioHandle = handle(studio.cube.width, studioLifetime);
  const studioBinding: GlEnvironmentBinding = { cube: studio.cube, maxMip: studio.maxMip, ggx: false, brdf: null, basis: null, users: 0 };
  const live = new Map<Environment, { binding: GlEnvironmentBinding; lifetime: Lifetime }>();
  let kernels: GlEnvironmentKernels | null = null, brdf: GlTexture | null = null;
  // The bake and its GLSL: an engine that bakes no environment never loads them.
  let baker: typeof import('./environment-bake.ts') | null = null;

  return {
    studio: studioHandle,
    async create(source, options = {}) {
      const { size, rotation, maxRadiance } = checkEnvironmentOptions(options, defaultSize);
      if (mem.released) fail('createEnvironment: the engine was destroyed');
      if (!floatColor) {
        fail('createEnvironment: a custom environment is baked into float cube maps, which WebGL 2 renders only with EXT_color_buffer_float');
      }
      baker ??= await import('./environment-bake.ts');
      if (mem.released) fail('createEnvironment: the engine was destroyed');
      kernels ??= baker.createGlEnvironmentKernels(record, mem);
      brdf ??= baker.bakeGlEnvironmentBrdf(record, mem, kernels);
      const baked = baker.bakeGlEnvironment(record, mem, kernels, source, size, rotation, maxRadiance);
      const binding: GlEnvironmentBinding = {
        cube: baked.specular, maxMip: baked.maxMip, ggx: true, brdf, basis: ambientBasisOf(baked.irradianceTexels), users: 0,
      };
      const lifetime: Lifetime = { dispose: null };
      const env = handle(size, lifetime);
      lifetime.dispose = (): void => {
        if (binding.users > 0) fail('destroy environment: a live or loading scene uses it');
        live.delete(env);
        lifetime.dispose = null;
        release(mem, baked.specular);
        release(mem, baked.irradiance);
      };
      live.set(env, { binding, lifetime });
      return env;
    },
    acquire(environment = studioHandle) {
      if (mem.released) fail('createScene: the engine was destroyed');
      const binding = environment === studioHandle ? studioBinding : live.get(environment)?.binding;
      if (binding === undefined) fail('createScene: environment must be live and belong to this engine');
      binding.users++;
      return binding;
    },
    close(lost) {
      studioLifetime.dispose = null;
      for (const asset of live.values()) asset.lifetime.dispose = null;
      live.clear();
      if (kernels !== null) baker!.deleteGlEnvironmentKernels(record.gl, kernels, lost);
      kernels = null;
    },
  };
}
