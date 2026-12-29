// Collection from a live engine, through its public methods and stats. The engine knows nothing of it.
import { fail } from '../core/assert.ts';
import type { Engine } from '../engine.ts';
import type { FrameQueue } from '../engine-frame-queue.ts';
import { override } from './frame-session.ts';
import type { Trace } from './trace.ts';

/** A trace collecting from an engine or a frame queue. */
export interface Attachment {
  /** Puts the original methods back. A second call does nothing. */
  detach(): void;
}

const attached = new WeakSet<object>();

/** What stands in for each wrapped method, given the method below it. */
type Wrappers<T> = { [K in keyof T]?: (next: T[K]) => T[K] };

/** Replaces methods of `target` and returns what puts them back, in any order with the other tools (wrap.ts). */
function wrap<T extends object>(target: T, what: string, wrappers: (active: () => boolean) => Wrappers<T>): Attachment {
  if (attached.has(target)) fail(`${what}: a trace is already attached`);
  attached.add(target);
  let active = true;
  const own = wrappers(() => active);
  const undo = (Object.keys(own) as (keyof T)[]).map(key => override(target, key, own[key]!));
  return {
    detach() {
      if (!active) return;
      active = false;
      attached.delete(target);
      for (const off of undo) off();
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
  // A view list's passes write no frame stats of their own that tell the views apart: each view's span comes from
  // ViewList.gpu, and the trace is shown stats without the single camera's result, which is one of those spans.
  const viewStats = Object.create(stats, { timestampQuery: { value: false } }) as typeof stats;
  /** Per view list, the spans already seen of each view. */
  const seen = new WeakMap<object, number[]>();
  const sampleViews = (list: Parameters<Engine['frameViews']>[1]): void => {
    let counts = seen.get(list);
    // Results that arrived before the trace listened have no row to go to.
    if (counts === undefined) seen.set(list, counts = list.views.map((_, view) => list.gpu(view)?.samples ?? 0));
    for (let view = 0; view < counts.length; view++) {
      const gpu = list.gpu(view);
      if (gpu === null || gpu.samples === counts[view]) continue;
      counts[view] = gpu.samples;
      trace.sample({
        run: trace.run, frame: gpu.sampleFrame, view, spanMs: gpu.spanMs, arrivalFrame: stats.frame,
        ...(gpu.endNs > 0 ? { beginMs: gpu.beginNs / 1e6, endMs: gpu.endNs / 1e6 } : {}),
      });
    }
  };
  const attachment = wrap<Engine>(engine, 'attach', active => ({
    frame: frame => (scene, camera, now, update) => {
      const before = stats.frame, t0 = performance.now();
      frame(scene, camera, now, update);
      // An update that destroys the scene ends the frame before anything is submitted.
      if (!active() || stats.frame === before) return;
      input[0] = now;
      input[1] = performance.now() - t0;
      input[2] = NaN;
      trace.commit(stats, 0);
    },
    frameViews: frameViews => (scene, views, now, update) => {
      const before = stats.frame, t0 = performance.now();
      frameViews(scene, views, now, update);
      if (!active() || stats.frame === before) return;
      input[0] = now;
      input[1] = performance.now() - t0;
      input[2] = NaN;
      for (let view = 0; view < views.views.length; view++) {
        const record = views.record(view);
        // A view that lost its history this frame (a cut, a resize, another camera), not one drawn for the first time, nor
        // one whose upscaler carries its colour over a change of the render scale.
        if (record.frame === stats.frame && !record.visibilityValid && record.colorAge === 0 && record.reason !== 'first') trace.mark('historyReset');
        trace.commit(viewStats, view);
      }
      sampleViews(views);
    },
    start: start => (scene, camera, update, after) => {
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
    cut: cut => () => {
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
  const attachment = wrap<FrameQueue>(queue, 'watchQueue', active => ({
    trySubmit: trySubmit => (draw, signal) => {
      const wait = trySubmit(draw, signal);
      if (wait === null && active() && queue.available) trace.skip(performance.now(), 'queue');
      return wait;
    },
  }));
  trace.instrumentation.add('queue');
  return attachment;
}
