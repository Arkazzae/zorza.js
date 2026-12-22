// What optional entries (zorzajs/video, zorzajs/readback) do in a scene's frames, through the one field both renderers
// call (SceneCore.frameHook). Fetched with those entries only.

import { record, COUNT_NONE } from '../gpu/resources.ts';
import type { SceneCore } from './backend.ts';

/**
 * Called as a frame of the scene starts: `backend` is the WebGPU Renderer or the WebGL 2 context's record (Gl), `view`
 * the camera view's destination or undefined/null for Engine.frame. True asks the frame to keep its depth (WebGPU).
 */
export type FrameHook = (backend: unknown, view: unknown) => boolean | void;

const hooks = new WeakMap<SceneCore, Set<FrameHook>>();

/**
 * Runs `hook` at every frame of `scene`, until the returned call. `release` is called once: by that call, or when the
 * scene is destroyed.
 */
export function addFrameHook(scene: SceneCore, hook: FrameHook, release: () => void): () => void {
  let all = hooks.get(scene);
  if (all === undefined) {
    const made = all = new Set<FrameHook>();
    hooks.set(scene, made);
    scene.frameHook = (backend, view) => {
      let depth = false;
      for (const h of made) if (h(backend, view) === true) depth = true;
      return depth;
    };
  }
  all.add(hook);
  const entry = {
    label: 'frame hook',
    destroy: () => {
      all.delete(hook);
      release();
    },
  } as unknown as GPUBuffer;
  record(scene.mem, entry, COUNT_NONE, 0);
  return () => {
    if (!all.has(hook)) return;
    scene.mem.owned.delete(entry);
    entry.destroy();
  };
}
