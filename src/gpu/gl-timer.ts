import type { GlBase } from './gl.ts';
import type { GpuViewSample } from './gpu-sample.ts';

interface TimerExtension {
  readonly TIME_ELAPSED_EXT: GLenum;
  readonly GPU_DISJOINT_EXT: GLenum;
}

interface Slot {
  readonly query: WebGLQuery;
  frame: number;
  /** The context's disjoint count when the query began. */
  epoch: number;
  pending: boolean;
}

/**
 * GPU_DISJOINT_EXT clears as it is read, so every timer of a context counts what any of them saw: a query that began
 * before the latest disjoint event is thrown away.
 */
const disjoints = new WeakMap<object, { count: number }>();

export interface GlTimer extends GpuViewSample {
  /** The frame of the newest span: sampleFrame under the name the 2D renderer reads. */
  readonly sampleTag: number;
  begin(tag: number): void;
  end(discard?: boolean): void;
  destroy(): void;
}

/**
 * Queries are polled on later frames. Busy or disjoint slots never stall submission, and nothing is allocated after
 * creation. Time-elapsed queries cannot nest, so an open one (the page's own) leaves the frame unmeasured.
 */
export function createGlTimer(owner: GlBase, view = 0): GlTimer | null {
  const { gl } = owner;
  if (!owner.caps.timerQuery) return null;
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExtension | null;
  if (!ext) return null;
  const slots: Slot[] = [];
  for (let i = 0; i < 4; i++) {
    const query = gl.createQuery();
    if (query) slots.push({ query, frame: 0, epoch: 0, pending: false });
  }
  if (!slots.length) return null;
  let shared = disjoints.get(gl);
  if (shared === undefined) disjoints.set(gl, shared = { count: 0 });
  const seen = shared;
  let active: Slot | null = null, samples = 0, frame = 0, ms = 0, dropped = 0, expired = 0;
  return {
    view,
    beginNs: 0,
    endNs: 0,
    get samples() { return samples; },
    get sampleTag() { return frame; },
    get sampleFrame() { return frame; },
    get spanMs() { return ms; },
    get dropped() { return dropped; },
    get expired() { return expired; },
    begin(tag: number): void {
      if (gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean) seen.count++;
      let available: Slot | null = null;
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        if (slot.pending && gl.getQueryParameter(slot.query, gl.QUERY_RESULT_AVAILABLE)) {
          slot.pending = false;
          if (slot.epoch === seen.count && slot.frame > 0 && slot.frame >= frame) {
            ms = (gl.getQueryParameter(slot.query, gl.QUERY_RESULT) as number) / 1e6;
            frame = slot.frame;
            samples++;
          } else expired++;
        }
        if (!slot.pending) available ??= slot;
      }
      if (available === null || gl.getQuery(ext.TIME_ELAPSED_EXT, gl.CURRENT_QUERY)) {
        dropped++;
        return;
      }
      gl.beginQuery(ext.TIME_ELAPSED_EXT, available.query);
      active = available;
      active.frame = tag;
      active.epoch = seen.count;
    },
    end(discard = false): void {
      if (!active) return;
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      // Drain aborted queries like disjoint samples, without publishing their frame tag.
      if (discard) active.frame = 0;
      active.pending = true;
      active = null;
    },
    destroy(): void {
      if (!owner.lost) for (const slot of slots) gl.deleteQuery(slot.query);
      slots.length = 0;
    },
  };
}
