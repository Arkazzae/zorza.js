import { listen, viewports } from './viewport.ts';

export type Update = (dt: number, time: number) => void;
export type Renderer<S, C> =
  | { readonly lost: boolean; render: (scene: S, camera: C) => void }
  | { readonly destroyed: boolean; frame: (scene: S, camera: C, now: number, update?: Update) => void };

/**
 * Draw on demand with invalidate() or continuously with start(). Use one driver per engine.
 * stop() cancels the queued frame and keeps elapsed update time. An update already in progress
 * finishes its frame unless it destroys the scene or engine.
 *
 * update receives seconds. Stills and the first frame after start or resume have dt = 0.
 * Later steps are capped at 0.1 s. In 3D, engine.frame receives the original rAF timestamp
 * and supplies the step, including fixedDt. Its own clock advances normally on every draw.
 */
export function createRenderLoop<S extends { readonly destroyed: boolean }, C>(
  engine: Renderer<S, C>, scene: S, camera: C, update?: Update,
) {
  let pending: number | undefined;
  let running = false, first = true, previous = -1, time = 0;
  const view = viewports.get(engine);
  let unwatch: (() => void) | undefined, applyingSize = false;

  function closed(): boolean {
    return scene.destroyed || ('frame' in engine ? engine.destroyed || !!view?.device?.lost : engine.lost);
  }

  function invalidate(): void {
    if (pending !== undefined || applyingSize) return;
    if (closed()) return stop();
    pending = requestAnimationFrame(draw);
    if (view && !unwatch) unwatch = listen(view, invalidate, invalidate);
  }

  function start(): void {
    running = true;
    invalidate();
  }

  function stop(): void {
    running = false;
    previous = -1;
    unwatch?.();
    unwatch = undefined;
    if (pending !== undefined) cancelAnimationFrame(pending);
    pending = undefined;
  }

  function advance(delta: number): void {
    applyingSize = false;
    const dt = first ? 0 : Math.min(delta, 0.1);
    time += dt;
    update?.(dt, time);
  }

  function draw(now: number): void {
    pending = undefined;
    if (closed()) return stop();
    first = previous < 0;
    const valid = Number.isFinite(now) && now >= 0 && now >= previous;
    const delta = valid ? (now - previous) * 0.001 : 0;
    if (running && valid) previous = now;
    try {
      if ('frame' in engine) {
        // The size applied before the update is already covered by this draw.
        applyingSize = true;
        engine.frame(scene, camera, now, advance);
      }
      else {
        advance(delta);
        if (!closed()) engine.render(scene, camera);
      }
    } catch (error) {
      stop();
      throw error;
    } finally {
      applyingSize = false;
    }
    if (closed()) stop();
    else if (running) invalidate();
  }

  return { invalidate, start, stop };
}
