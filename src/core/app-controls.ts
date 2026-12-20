import { fail } from './assert.ts';
import { createRenderLoop, type Renderer, type Update } from './render-loop.ts';

/** Controls for one scene and camera. Each app owns its engine and a single animation loop. */
export interface AppControls {
  /** Schedule continuous drawing. Resolves on scheduling, before the first frame is presented. */
  start(update?: Update): Promise<void>;
  /** Cancel continuous drawing and any start still waiting for the scene. */
  stop(): void;
  /** Stop the loop and release the engine, including all of its scenes. */
  destroy(): void;
}

export function appControls<S extends { readonly destroyed: boolean }, C>(
  engine: Renderer<S, C> & { destroy(): void }, scene: S, camera: C, ready?: () => Promise<void>,
): AppControls {
  let generation = 0, destroyed = false, tick: Update | undefined;
  const loop = createRenderLoop(engine, scene, camera, (dt, time) => tick?.(dt, time));

  function stop(): void {
    generation++;
    tick = undefined;
    loop.stop();
  }

  return {
    async start(update) {
      if (destroyed || scene.destroyed) fail('app.start: the app or scene was destroyed');
      const request = ++generation;
      if (ready) {
        // A 2D edit can extend preparation while a previous promise is settling.
        let pending: Promise<void>;
        do {
          pending = ready();
          await pending;
          if (request !== generation) return;
        } while (pending !== ready());
        if (scene.destroyed) fail('app.start: the app or scene was destroyed');
      }
      tick = update;
      loop.start();
    },
    stop,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stop();
      engine.destroy();
    },
  };
}
