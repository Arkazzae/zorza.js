// Collection from a live engine, through its public methods and stats. The engine knows nothing of it.
import { fail } from '../core/assert.ts';
import type { Engine } from '../engine.ts';
import type { FrameQueue } from '../engine-frame-queue.ts';
import type { Trace } from './trace.ts';

/** A trace collecting from an engine or a frame queue. */
export interface Attachment {
  /** Puts the original methods back. A second call does nothing. */
  detach(): void;
}

const attached = new WeakSet<object>();

/** Replaces methods of `target` and returns what puts them back. */
function wrap<T extends object>(target: T, what: string, wrappers: (active: () => boolean) => Partial<T>): Attachment {
  if (attached.has(target)) fail(`${what}: a trace is already attached`);
  attached.add(target);
  let active = true;
  const originals: Partial<T> = {}, own = wrappers(() => active);
  for (const key of Object.keys(own) as (keyof T)[]) {
    originals[key] = target[key];
    target[key] = own[key]!;
  }
  return {
    detach() {
      if (!active) return;
      active = false;
      attached.delete(target);
      // A method someone else wrapped since stays theirs; ours then only passes through.
      for (const key of Object.keys(own) as (keyof T)[]) if (target[key] === own[key]) target[key] = originals[key]!;
    },
  };
}

/**
 * Records every frame `engine` draws into `trace`: `frame`, `frameViews` (a row per view), the loop of a later
 * `start`, and `cut` as a mark. Attach before `start`, which keeps the functions it was given. Under `start` the
 * caller time is not measured. A `ViewList.cut` has no hook; call `trace.mark('cut')` with it.
 */
export function attach(engine: Engine, trace: Trace): Attachment {
  if (engine.destroyed) fail('attach: the engine was destroyed');
  const input = trace.input, stats = engine.stats;
  const frame = engine.frame, frameViews = engine.frameViews, start = engine.start, cut = engine.cut;
  const attachment = wrap<Engine>(engine, 'attach', active => ({
    frame(scene, camera, now, update) {
      const before = stats.frame, t0 = performance.now();
      frame(scene, camera, now, update);
      // An update that destroys the scene ends the frame before anything is submitted.
      if (!active() || stats.frame === before) return;
      input[0] = now;
      input[1] = performance.now() - t0;
      input[2] = NaN;
      trace.commit(stats, 0);
    },
    frameViews(scene, views, now, update) {
      const before = stats.frame, t0 = performance.now();
      frameViews(scene, views, now, update);
      if (!active() || stats.frame === before) return;
      input[0] = now;
      input[1] = performance.now() - t0;
      input[2] = NaN;
      for (let view = 0; view < views.views.length; view++) trace.commit(stats, view);
    },
    start(scene, camera, update, after) {
      start(scene, camera, update, () => {
        if (active()) {
          // The loop hands `after` no timestamp: the engine clock holds the callbacks' interval.
          input[0] = performance.now();
          input[1] = NaN;
          input[2] = stats.frameMs;
          trace.commit(stats, 0);
        }
        after?.();
      });
    },
    cut() {
      cut();
      if (active()) trace.mark('cut');
    },
  }));
  const { caps } = engine;
  trace.meta.backend ??= engine.backend;
  trace.meta.adapter ??= { vendor: caps.vendor, architecture: caps.architecture, fallback: caps.isFallbackAdapter };
  trace.meta.browser ??= (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? null;
  trace.instrumentation.add('engine');
  return attachment;
}

/** Records each callback `queue` turns away because the GPU is busy, as a skipped callback with `queuePressure`. */
export function watchQueue(queue: FrameQueue, trace: Trace): Attachment {
  const trySubmit = queue.trySubmit;
  const attachment = wrap<FrameQueue>(queue, 'watchQueue', active => ({
    trySubmit(draw, signal) {
      const wait = trySubmit(draw, signal);
      if (wait === null && active() && queue.available) trace.skip(performance.now(), 'queue');
      return wait;
    },
  }));
  trace.instrumentation.add('queue');
  return attachment;
}
