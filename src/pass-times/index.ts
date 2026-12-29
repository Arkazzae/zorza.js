// Package entry of `zorzajs/pass-times`: GPU times of the passes of a screen pass list, and of the engine's passes while
// a view list draws. Nothing of it is part of `zorzajs`: a game that does not import it downloads none of it.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { SceneCore } from '../render/backend.ts';
import { addFrameHook } from '../render/frame-hooks.ts';
import type { PassTimes } from '../render/pass-timers.ts';
import { createPassTimingsState } from '../render/pass-times-state.ts';
import type { RenderScene } from '../render/renderer.ts';
import type { WebGpuBackend } from '../render/webgpu-backend.ts';

export type { PassTimes } from '../render/pass-timers.ts';

/** One scene's pass times, from createPassTimes: live objects, read them after a frame. */
export interface PassTimings {
  /** False without GPU timer queries, or with EngineOptions.timestamps false: every time then stays 0. */
  readonly available: boolean;
  /**
   * Milliseconds of each of the engine's passes, as stats.gpuMs names them, summed over the views of a frame. WebGPU:
   * with a single camera it is stats.gpuMs. All 0 on WebGL 2, which times no engine pass.
   */
  readonly engine: Readonly<PassTimes>;
  /**
   * Milliseconds of each pass of the screen pass list by its name, summed over the views that ran it; 0 for one that did
   * not run. Empty for a scene without a list.
   */
  readonly screen: Readonly<Record<string, number>>;
  /** Times `engine` and `screen` were filled. A sample arrives some frames after its own. */
  readonly samples: number;
  /** Stops measuring and frees the queries. Destroying the scene does too. */
  remove(): void;
}

const taken = new WeakSet<object>();

/**
 * Measures the GPU time of passes from the next frame on. A load step: await it before the frames it should time. A scene
 * has one at a time. Measuring costs a little: its readbacks allocate, and on WebGL 2 `stats.gpuMs.total` is not measured
 * while it is on, since the queries cannot nest.
 */
export async function createPassTimes(scene: Scene): Promise<PassTimings> {
  if (typeof scene !== 'object' || scene === null) fail('createPassTimes: expected a scene from engine.createScene');
  if (scene.destroyed) fail('createPassTimes: the scene was destroyed');
  const internal = scene.internal as unknown as SceneCore;
  const host = internal.host;
  if (host === undefined) fail('createPassTimes: expected a scene from engine.createScene');
  if (taken.has(internal)) fail('createPassTimes: the scene already has pass times; remove() them first');
  taken.add(internal);
  try {
    const [backend] = host;
    if (backend.backend === 'webgpu') {
      const r = (backend as WebGpuBackend).renderer, chain = (internal as unknown as RenderScene).chain;
      const state = createPassTimingsState(chain?.plan.passes.map((p) => p.name) ?? []);
      if (!r.timer.enabled) return handle(state, false, () => {});
      const { createGpuPassTimes } = await import('../render/pass-times-webgpu.ts');
      if (scene.destroyed) fail('createPassTimes: the scene was destroyed while the pass times were prepared');
      const made = createGpuPassTimes(r, internal.mem, state);
      if (chain) chain.timing = made.pass;
      const stop = addFrameHook(internal, (drawing) => { made.frame(drawing as typeof r); }, () => {
        if (chain) chain.timing = null;
        made.release();
      });
      return handle(state, true, stop);
    }
    const chain = (internal as unknown as import('../render/gl/scene.ts').GlRenderScene & { chain?: import('../render/gl/screen-chain.ts').GlScreenChain | null }).chain;
    const state = createPassTimingsState(chain?.plan.passes.map((p) => p.name) ?? []);
    const { createGlPassTimes } = await import('../render/gl/pass-times.ts');
    if (scene.destroyed) fail('createPassTimes: the scene was destroyed while the pass times were prepared');
    let made: import('../render/gl/pass-times.ts').GlPassTimes | null = null, stop = (): void => {};
    if (backend.stats.timestampQuery) {
      let hooked = false;
      // The context's record reaches the module with the first frame.
      stop = addFrameHook(internal, (record, view) => {
        if (!hooked) {
          hooked = true;
          made = createGlPassTimes(record as Parameters<typeof createGlPassTimes>[0], state);
          if (chain) chain.timing = made;
        }
        made?.frame((view as object | null) ?? null);
      }, () => {
        if (chain) chain.timing = null;
        made?.release();
      });
    }
    return handle(state, backend.stats.timestampQuery, stop);
  } catch (error) {
    taken.delete(internal);
    throw error;
  }

  function handle(state: { engine: PassTimes; screen: Record<string, number>; samples: number }, available: boolean, stop: () => void): PassTimings {
    let removed = false;
    return {
      available, engine: state.engine, screen: state.screen,
      get samples() { return state.samples; },
      remove() {
        if (removed) return;
        removed = true;
        stop();
        taken.delete(internal);
      },
    };
  }
}
