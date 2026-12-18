import type { GlBase } from './gl.ts';

interface TimerExtension {
  readonly TIME_ELAPSED_EXT: GLenum;
  readonly GPU_DISJOINT_EXT: GLenum;
}

interface Slot {
  readonly query: WebGLQuery;
  frame: number;
  pending: boolean;
}

/** Queries are polled on later frames. Busy or disjoint slots never stall submission. */
export function createGlTimer(owner: GlBase) {
  const { gl } = owner;
  if (!owner.caps.timerQuery) return null;
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExtension | null;
  if (!ext) return null;
  const slots: Slot[] = [];
  for (let i = 0; i < 4; i++) {
    const query = gl.createQuery();
    if (query) slots.push({ query, frame: 0, pending: false });
  }
  if (!slots.length) return null;
  let active: Slot | null = null, samples = 0, frame = 0, ms = 0;
  return {
    get samples() { return samples; },
    get sampleTag() { return frame; },
    get spanMs() { return ms; },
    begin(tag: number): void {
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
      let available: Slot | null = null;
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        if (disjoint && slot.pending) slot.frame = 0;
        if (slot.pending && gl.getQueryParameter(slot.query, gl.QUERY_RESULT_AVAILABLE)) {
          slot.pending = false;
          if (!disjoint && slot.frame > 0 && slot.frame >= frame) {
            ms = (gl.getQueryParameter(slot.query, gl.QUERY_RESULT) as number) / 1e6;
            frame = slot.frame;
            samples++;
          }
        }
        if (!slot.pending) available ??= slot;
      }
      if (!disjoint && available) {
        gl.beginQuery(ext.TIME_ELAPSED_EXT, available.query);
        active = available;
        active.frame = tag;
      }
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
