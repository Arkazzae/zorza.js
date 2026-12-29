// Slicing a scene edit's CPU work between frames (RFC 22 E1, EditPlan.budgetMs). A backend's prepare runs as one async
// task; between units of its work (a chunk planned and recorded, a chunk encoded again) it asks the slicer, which
// answers with a promise once the slice has run budgetMs: awaiting it ends the task (a macrotask, so the browser can
// draw a frame) and the next unit starts a new slice. A unit that alone runs past the budget is not cut: the slice it
// ends is longer, and the report shows it (EditReport.longestSliceMs).

/** The slices of one prepare: how many so far and the longest (ms), and the question asked between units of work. */
export interface EditSlicer {
  readonly budgetMs: number;
  slices: number;
  longestMs: number;
  /** Between units of work: a promise to await once the slice has run budgetMs (the task then yields), else undefined. */
  next(): Promise<void> | undefined;
  /** Ends the last slice: call once the prepare's work is done. */
  end(): void;
}

/** A new task: setImmediate under Node, a message on a fresh channel in a browser (no timer clamping). */
export function macrotask(): Promise<void> {
  const immediate = (globalThis as { setImmediate?: (f: () => void) => unknown }).setImmediate;
  if (typeof immediate === 'function') return new Promise((resolve) => { immediate(resolve); });
  return new Promise((resolve) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => { c.port1.close(); resolve(); };
    c.port2.postMessage(0);
  });
}

/** A slicer for `budgetMs` of work a slice, starting its first slice now. `now` and `yieldTask` are for tests. */
export function createEditSlicer(budgetMs: number, now: () => number = () => performance.now(), yieldTask: () => Promise<void> = macrotask, signal?: AbortSignal): EditSlicer {
  let start = now();
  const close = (): void => {
    const ms = now() - start;
    s.slices++;
    if (ms > s.longestMs) s.longestMs = ms;
  };
  const s: EditSlicer = {
    budgetMs, slices: 0, longestMs: 0,
    next() {
      if (now() - start < budgetMs) return undefined;
      close();
      return yieldTask().then(() => { signal?.throwIfAborted(); start = now(); });
    },
    end() { close(); },
  };
  return s;
}

/** Runs `steps` to their end, a slice of `slicer` at a time (at once without one). */
export async function runSliced<T>(steps: Generator<unknown, T, void>, slicer: EditSlicer | null): Promise<T> {
  let step = steps.next();
  while (!step.done) {
    const due = slicer?.next();
    if (due !== undefined) await due;
    step = steps.next();
  }
  return step.value;
}
