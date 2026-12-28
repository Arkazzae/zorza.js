// Package entry `zorzajs/upscale`: temporal upscaling. The scene is drawn below the output's size and resolved to it
// over several jittered frames. createUpscaler loads the started WebGPU renderer's half (upscale-webgpu.ts), which
// stands in front of the temporal resolve and draws the frame while it is enabled. A game that imports nothing from
// here fetches none of it, and the resolve of PostSettings.taa stays as it is.

import { fail } from '../core/assert.ts';
import { COUNT_NONE, createMemory, record, release, releaseScope, type OwnedGpuObject } from '../gpu/resources.ts';
import type { SceneCore } from './backend.ts';
import type { RenderScene } from './renderer.ts';
import type { UpscalerState } from './upscale-webgpu.ts';
import type { WebGpuBackend } from './webgpu-backend.ts';

/** What createUpscaler takes: the scene createScene returned. */
export interface UpscalerScene {
  readonly destroyed: boolean;
}

/**
 * The upscaler of an engine. It draws the picture Engine.frame draws, whichever of its scenes is rendered. Camera views
 * (Engine.frameViews), stereo pairs and cube captures are not upscaled: they are drawn as without it, temporal views
 * with their own resolve. The render scale is PostSettings.renderScale.
 */
export interface Upscaler {
  /** Set false to draw as without the upscaler, at no upscaling cost. True at the start. */
  enabled: boolean;
  /** True in frames the upscaler draws. */
  readonly active: boolean;
  /**
   * Why it does not draw: the WebGL 2 backend, a multisampled main pass (createEngine's `msaa: 1` is needed),
   * PostSettings.dynamicResolution, its textures being made (a few frames at the start), or the last frame being one of
   * camera views (Engine.frameViews), which are not upscaled. '' while it draws or is disabled.
   */
  readonly reason: '' | 'webgl2' | 'multisampled' | 'dynamic-resolution' | 'loading' | 'views';
  /** The mip level bias material textures are sampled with: log2(renderScale) - 1 below scale 1, else 0. */
  readonly mipBias: number;
  /** Releases what createUpscaler made. The next createUpscaler makes it again. */
  remove(): void;
}

const engines = new WeakSet<object>();

/**
 * Gives the engine that `scene` belongs to temporal upscaling. Load-time work; it goes with the scene, or earlier with
 * `remove()`. It needs WebGPU and `createEngine(canvas, { msaa: 1 })`; otherwise the returned upscaler never draws and
 * `reason` says why. Static draws recorded in bundles and the scene's materials are sampled with the mip bias; a
 * material variant first compiled after this call is not.
 *
 * @example
 * const engine = await createEngine(canvas, { msaa: 1 });
 * const upscaler = await createUpscaler(scene);
 * engine.post.renderScale = 0.67;
 */
export async function createUpscaler(scene: UpscalerScene): Promise<Upscaler> {
  if (scene === null || typeof scene !== 'object') fail('createUpscaler: give the scene createScene returned');
  if (scene.destroyed) fail('createUpscaler: the scene was destroyed');
  const core = (scene as unknown as { readonly internal?: SceneCore }).internal;
  if (core?.host === undefined) fail('createUpscaler: give the scene createScene returned');
  const [backend] = core.host;
  if (engines.has(backend)) fail('createUpscaler: the engine has an upscaler; remove() it first');
  const renderer = backend.backend === 'webgpu' ? (backend as WebGpuBackend).renderer : null;
  const inert = renderer === null ? 'webgl2' : renderer.targets.sampleCount > 1 ? 'multisampled' : '';
  const state: UpscalerState = { enabled: true, active: false, reason: inert, mipBias: 0, remove: () => {} };
  // An upscaler that cannot draw holds nothing.
  if (renderer === null || inert !== '') return state;
  const mem = createMemory(core.mem);
  engines.add(backend);
  let detach: () => void;
  try {
    const { attachUpscaler } = await import('./upscale-webgpu.ts');
    detach = await attachUpscaler(renderer, core as unknown as RenderScene, mem, state);
  } catch (error) {
    engines.delete(backend);
    releaseScope(mem);
    throw error;
  }
  // The one-pass way straight into the canvas (direct-pass.ts) has no temporal step.
  const holder = core as unknown as { direct?: unknown };
  const direct = holder.direct;
  if (direct !== undefined) holder.direct = null;
  let live = true;
  const stop = (): void => {
    if (!live) return;
    live = false;
    detach();
    engines.delete(backend);
    state.active = false;
    state.mipBias = 0;
  };
  // The upscaler's own scope goes with the scene's, or with remove().
  const owned = {
    label: 'upscaler',
    destroy: () => {
      stop();
      releaseScope(mem);
    },
  } as unknown as OwnedGpuObject;
  record(core.mem, owned, COUNT_NONE, 0);
  state.remove = () => {
    if (!live) return;
    stop();
    if (direct !== undefined && core.dynamic.sky === undefined) holder.direct = direct;
    release(core.mem, owned);
  };
  return state;
}
