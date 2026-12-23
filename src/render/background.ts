// Package entry `zorzajs/background`: what a scene draws where no surface is. createBackground loads the started
// renderer's half (background-webgpu.ts or gl/background.ts) and hangs what it made on the scene's dynamic set, which
// the renderers draw after the solids. A game that imports nothing from here fetches none of it.

import { fail } from '../core/assert.ts';
import { COUNT_NONE, createMemory, record, release, releaseScope, type OwnedGpuObject } from '../gpu/resources.ts';
import type { SceneCore } from './backend.ts';
import type { BackgroundState } from './background-common.ts';
import type { Background, BackgroundDesc, BackgroundScene } from './background-types.ts';
import type { GlBackend } from './gl/renderer.ts';
import type { RenderScene } from './renderer.ts';
import type { WebGpuBackend } from './webgpu-backend.ts';

export type {
  Background, BackgroundDesc, BackgroundFit, BackgroundHookDesc, BackgroundScene, BackgroundSource,
} from './background-types.ts';

const loading = new WeakSet<SceneCore>();

/**
 * Gives `scene` a background: a screen image, a sky that turns with the camera or a hook, apart from the environment
 * that lights the scene. Load-time work. The background goes with the scene, or earlier with its `remove()`. It is not
 * fogged, and a scene with display-space fog is refused.
 *
 * @example
 * const sky = await createBackground(scene, { sky: parseRgbe(bytes) });
 * sky.rotation = Math.PI / 2;
 */
export async function createBackground(scene: BackgroundScene, desc: BackgroundDesc): Promise<Background> {
  if (scene === null || typeof scene !== 'object') fail('createBackground: give the scene createScene returned');
  if (scene.destroyed) fail('createBackground: the scene was destroyed');
  const core = (scene as unknown as { readonly internal?: SceneCore }).internal;
  if (core?.host === undefined) fail('createBackground: give the scene createScene returned');
  if (core.fog?.space === 'srgb') {
    fail('createBackground: a scene with display-space fog keeps no linear colour to draw into; use fog space \'linear\'');
  }
  if (core.dynamic.sky !== undefined || loading.has(core)) fail('createBackground: the scene has a background; remove() it first');
  if (desc === null || typeof desc !== 'object') fail('createBackground: give { image }, { sky } or { hook }');
  const [backend] = core.host, mem = createMemory(core.mem);
  loading.add(core);
  let state: BackgroundState;
  try {
    state = backend.backend === 'webgpu'
      ? await (await import('./background-webgpu.ts')).attachWebGpuBackground((backend as WebGpuBackend).renderer, core as unknown as RenderScene, mem, desc)
      : (await import('./gl/background.ts')).attachGlBackground((backend as GlBackend).particleHost, mem, desc);
    if (scene.destroyed || mem.released) fail('createBackground: the scene was destroyed while the background loaded');
  } catch (error) {
    releaseScope(mem);
    throw error;
  } finally {
    loading.delete(core);
  }
  // The WebGPU one-pass way straight into the canvas (direct-pass.ts) draws no background.
  const holder = core as unknown as { direct?: unknown };
  const direct = holder.direct;
  if (direct !== undefined) holder.direct = null;
  // The background's own scope goes with the scene's, or with remove().
  const owned = { label: 'background', destroy: () => releaseScope(mem) } as unknown as OwnedGpuObject;
  record(core.mem, owned, COUNT_NONE, 0);
  core.dynamic.sky = state;
  state.remove = () => {
    if (core.dynamic.sky !== state) return;
    core.dynamic.sky = undefined;
    state.upload = null;
    state.removed = true;
    if (direct !== undefined) holder.direct = direct;
    release(core.mem, owned);
  };
  return state;
}
