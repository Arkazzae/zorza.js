// Loaded once, only by engines requesting explicit submission pacing. A completion is a GPU fence,
// independent of canvas presentation. Waiting never blocks the main thread.
import type { RenderBackend } from './render/backend.ts';
import type { GlBackend } from './render/gl/renderer.ts';
import type { WebGpuBackend } from './render/webgpu-backend.ts';

export type FrameCompletion = 'complete' | 'cancelled' | 'destroyed' | 'lost' | 'unavailable';

/** @experimental GPU submission back-pressure for an application-owned loop. */
export interface FrameQueue {
  readonly pending: number;
  /** False after teardown, loss or fence failure. Use the ordinary animation loop when unsupported. */
  readonly available: boolean;
  /**
   * Submit one synchronous draw. Returns null without drawing if busy or unavailable.
   * Aborting stops the caller's wait. Work already on the GPU still occupies a slot until it finishes.
   */
  trySubmit(draw: () => void, signal?: AbortSignal): Promise<FrameCompletion> | null;
}

export function createFrameQueue(backend: RenderBackend): FrameQueue & { destroy(): void } {
  const gpu = backend.backend === 'webgpu' ? (backend as WebGpuBackend).gpu : null;
  const owner = gpu ? null : (backend as GlBackend).gl;
  const gl = owner?.gl;
  const waiting = new Set<(result: FrameCompletion) => void>();
  let closed: FrameCompletion | null = null;
  const lost = (): boolean => gpu?.lost ?? owner!.lost;
  const close = (result: FrameCompletion): void => {
    closed ??= result;
    for (const done of waiting) done(closed);
  };
  if (gpu) {
    if (!gpu.device.queue.onSubmittedWorkDone) closed = 'unavailable';
    else void gpu.device.lost.then(() => close('lost'));
  } else if (!gl?.fenceSync || !gl.clientWaitSync || !gl.deleteSync) closed = 'unavailable';

  let drawing = false;
  return {
    destroy() { close('destroyed'); },
    get pending() { return waiting.size; },
    get available() { return !closed && !lost(); },
    trySubmit(draw, signal) {
      if (closed || drawing || waiting.size >= 2 || lost()) return null;
      if (signal?.aborted) return Promise.resolve('cancelled');
      drawing = true;
      try { draw(); } finally { drawing = false; }
      if (closed || lost()) return Promise.resolve(closed ?? 'lost');
      return new Promise<FrameCompletion>((resolve) => {
        let sync: WebGLSync | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cancel = (): void => resolve('cancelled');
        const done = (result: FrameCompletion): void => {
          if (!waiting.delete(done)) return;
          signal?.removeEventListener('abort', cancel);
          if (timer !== undefined) clearTimeout(timer);
          if (sync && !lost()) gl!.deleteSync(sync);
          resolve(result);
        };
        waiting.add(done);
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel, { once: true });
        const failed = (): void => close(lost() ? 'lost' : 'unavailable');
        try {
          if (gpu) {
            void gpu.device.queue.onSubmittedWorkDone().then(() => lost() ? close('lost') : done('complete'), failed);
          } else {
            const ctx = gl!;
            sync = ctx.fenceSync(ctx.SYNC_GPU_COMMANDS_COMPLETE, 0);
            if (!sync) { failed(); return; }
            ctx.flush();
            const poll = (): void => {
              if (lost()) { close('lost'); return; }
              const state = ctx.clientWaitSync(sync!, 0, 0);
              if (state === ctx.TIMEOUT_EXPIRED) timer = setTimeout(poll, 1);
              else if (state === ctx.WAIT_FAILED) failed();
              else done('complete');
            };
            timer = setTimeout(poll, 0);
          }
        } catch { failed(); }
      });
    },
  };
}
