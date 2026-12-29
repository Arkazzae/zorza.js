// Package entry `zorzajs/upscale`: temporal upscaling. The scene is drawn below the output's size and resolved to it
// over several jittered frames. createUpscaler loads the started WebGPU renderer's half (upscale-webgpu.ts), which
// stands in front of the temporal resolve and draws the frame while it is enabled. A game that imports nothing from
// here fetches none of it, and the resolve of PostSettings.taa stays as it is.

import { fail } from '../core/assert.ts';
import { COUNT_NONE, createMemory, record, release, releaseScope, type OwnedGpuObject } from '../gpu/resources.ts';
import { CANVAS } from '../scene-contract/views.ts';
import type { SceneCore } from './backend.ts';
import type { RenderScene } from './renderer.ts';
import type { UpscalerState, UpscalerStatus } from './upscale-webgpu.ts';
import type { WebGpuBackend } from './webgpu-backend.ts';

/** What createUpscaler takes: the scene createScene returned. */
export interface UpscalerScene {
  readonly destroyed: boolean;
}

/** What createUpscaler may be given besides the scene. */
export interface UpscalerOptions {
  /** Upscaler.maxBytes at the start. No limit by default. */
  readonly maxBytes?: number;
}

/** What Upscaler.view takes: the list Engine.prepareViews returned. */
export interface UpscalerViews {
  readonly views: readonly { readonly destination?: number; readonly temporalScale?: number; readonly upscale?: boolean }[];
  record(index: number): object;
}

/**
 * The upscaler of an engine. It draws the picture Engine.frame draws, whichever of its scenes is rendered, and the canvas
 * views of Engine.frameViews that have no temporalScale of their own, each with a history of its own. Views into textures
 * (cube captures among them) are drawn as without it, temporal views with their own resolve. The render scale is
 * PostSettings.renderScale.
 */
export interface Upscaler {
  /** Set false to draw as without the upscaler, at no upscaling cost. True at the start. */
  enabled: boolean;
  /**
   * The most bytes of textures the upscaler holds, over the engine's own picture and all views together: 48 a pixel of
   * the output at scale 1. What would pass it is drawn without upscaling, reason 'memory'. Infinity: no limit.
   */
  maxBytes: number;
  /** True in frames the upscaler draws: Engine.frame's picture, or any view of a list's. */
  readonly active: boolean;
  /**
   * Why it does not draw: the WebGL 2 backend, a multisampled main pass (createEngine's `msaa: 1` is needed),
   * or its textures being made (a few frames at the start); and for a camera view, its
   * `upscale: false` ('off'), a temporalScale of its own, a texture destination, or a side under 64 pixels ('small'); and
   * for either, textures that would pass maxBytes or that the device refuses ('memory'); and a camera view whose
   * upscaler could not be made ('failed', and the error went to onError). '' while it draws or is
   * disabled. After Engine.frameViews it says what that list's canvas views did.
   */
  readonly reason: '' | 'webgl2' | 'multisampled' | 'loading' | 'off' | 'temporal-view' | 'texture-view' | 'small' | 'memory' | 'failed';
  /** The mip level bias material textures are sampled with: log2(renderScale) - 1 below scale 1, else 0. */
  readonly mipBias: number;
  /** What it does with view `index` of a prepared list: one live object per view. */
  view(list: UpscalerViews, index: number): Readonly<{ active: boolean; reason: Upscaler['reason'] }>;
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
export async function createUpscaler(scene: UpscalerScene, options: UpscalerOptions = {}): Promise<Upscaler> {
  const maxBytes = options.maxBytes ?? Infinity;
  if (!(maxBytes >= 0)) fail('createUpscaler: maxBytes must be a number of bytes, 0 or more');
  if (scene === null || typeof scene !== 'object') fail('createUpscaler: give the scene createScene returned');
  if (scene.destroyed) fail('createUpscaler: the scene was destroyed');
  const core = (scene as unknown as { readonly internal?: SceneCore }).internal;
  if (core?.host === undefined) fail('createUpscaler: give the scene createScene returned');
  const [backend] = core.host;
  if (engines.has(backend)) fail('createUpscaler: the engine has an upscaler; remove() it first');
  const renderer = backend.backend === 'webgpu' ? (backend as WebGpuBackend).renderer : null;
  const inert = renderer === null ? 'webgl2' : renderer.targets.sampleCount > 1 ? 'multisampled' : '';
  const statuses = new WeakMap<object, UpscalerStatus>();
  const status = (record: object): UpscalerStatus => {
    let s = statuses.get(record);
    if (s === undefined) statuses.set(record, s = { active: false, reason: inert || 'loading', mipBias: 0 });
    return s;
  };
  const view = (list: UpscalerViews, index: number): UpscalerStatus => {
    // record() refuses an index out of range.
    const s = status(list.record(index)), v = list.views[index];
    const why = (v.destination ?? CANVAS) !== CANVAS ? 'texture-view' : v.temporalScale !== undefined ? 'temporal-view' : v.upscale === false ? 'off' : null;
    if (why !== null) s.reason = inert || why;
    return s;
  };
  const state: UpscalerState & Upscaler = { enabled: true, active: false, reason: inert, mipBias: 0, maxBytes, status, view, remove: () => {} };
  // An upscaler that cannot draw holds nothing.
  if (renderer === null || inert !== '') return state;
  const mem = createMemory(core.mem);
  engines.add(backend);
  let detach: () => void;
  try {
    const { attachUpscaler } = await import('./upscale-webgpu.ts');
    // `mem` hangs off the scene's scope, which is released only once: nothing may be made in it after that.
    if (scene.destroyed) fail('createUpscaler: the scene was destroyed');
    detach = await attachUpscaler(renderer, core as unknown as RenderScene, mem, state);
    if (scene.destroyed) {
      detach();
      fail('createUpscaler: the scene was destroyed');
    }
  } catch (error) {
    engines.delete(backend);
    releaseScope(mem);
    if (scene.destroyed) fail('createUpscaler: the scene was destroyed');
    throw error;
  }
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
    release(core.mem, owned);
  };
  return state;
}
