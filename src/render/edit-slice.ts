// Slicing a scene edit's CPU work between frames (RFC 22 E1, EditPlan.budgetMs). A backend's prepare runs as one async
// task; between units of its work (a static or a run of vertices merged, a step of a chunk's recording, a chunk encoded
// again) it asks the slicer, which answers with a promise once the slice has run budgetMs: awaiting it gives the thread
// up until the engine draws its next frame (frameYield), and the next unit starts a new slice. Yielding a task and
// no more is not enough: slices that follow each other at once keep frames waiting. A unit that alone runs past the
// budget is not cut: the slice it ends is longer, and the report shows it (EditReport.longestSliceMs).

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
function macrotask(): Promise<void> {
  const immediate = (globalThis as { setImmediate?: (f: () => void) => unknown }).setImmediate;
  if (typeof immediate === 'function') return new Promise((resolve) => { immediate(resolve); });
  return new Promise((resolve) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => { c.port1.close(); resolve(); };
    c.port2.postMessage(0);
  });
}

/** No engine frame for this long, and the loop may have stopped: from then the browser's own frames are counted. */
export const IDLE_MS = 100;
/** Idle times after which the loop counts as stopped whatever the browser draws: a second, as in a tab it has put aside. */
const IDLE_LIMIT = 10;

/** `then` after `ms`, and the way to call it off. */
function later(ms: number, then: () => void): () => void {
  const timer = setTimeout(then, ms);
  return () => { clearTimeout(timer); };
}

/** The browser's next frame, where there is one to ask for. */
function animation(): ((then: () => void) => void) | null {
  return typeof requestAnimationFrame === 'function' ? (then) => { requestAnimationFrame(then); } : null;
}

/**
 * The yield between two slices. While the engine draws frames (`nextFrame`, EditPlan.nextFrame), a slice waits for the
 * next one, so the prepare takes at most about a slice of each. A late frame is not a stopped loop: a busy GPU holds
 * back the browser's frames with the game's. The loop has stopped (none runs, a loading screen) when, IDLE_MS on, the
 * browser draws two frames and the engine none; slices then follow each other a task apart until it draws again. A
 * hidden tab draws none, so nothing is waited for there. With `noLoop` (EditPlan.noLoop) none is waited for from the
 * start, until a frame comes. An abort ends the wait. The arguments after `noLoop` are for tests.
 */
export function frameYield(
  nextFrame: (then: () => void) => void, signal?: AbortSignal, noLoop = false, task: () => Promise<void> = macrotask,
  after: typeof later = later, hidden: () => boolean = () => globalThis.document?.hidden === true,
  animationFrame: ((then: () => void) => void) | null = animation(),
): () => Promise<void> {
  let stopped = noLoop;
  if (noLoop) nextFrame(() => { stopped = false; });
  return async () => {
    let drawn = false, wake: (() => void) | null = null;
    // Asked before the task, so that a frame drawn during it counts. While stopped, the last one asked for still stands.
    if (!stopped) nextFrame(() => { drawn = true; stopped = false; wake?.(); });
    await task();
    if (drawn || stopped || signal?.aborted || hidden()) return;
    await new Promise<void>((resolve) => {
      let over = false, idles = 0, animations = 0, cancel: () => void;
      const finish = (): void => {
        if (over) return;
        over = true;
        cancel();
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const stall = (): void => { stopped = true; finish(); };
      const animated = (): void => {
        if (over) return;
        if (++animations === 2) stall();
        else animationFrame!(animated);
      };
      const idle = (): void => {
        if (animationFrame === null || hidden() || ++idles === IDLE_LIMIT) { stall(); return; }
        cancel = after(IDLE_MS, idle);
        if (idles === 1) animationFrame(animated);
      };
      cancel = after(IDLE_MS, idle);
      wake = finish;
      signal?.addEventListener('abort', finish);
    });
    // A task after the frame: the rest of the frame's own code has run by then.
    if (drawn && !signal?.aborted) await task();
  };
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
export async function runSliced<T>(steps: Generator<void, T>, slicer: EditSlicer | null): Promise<T> {
  let step = steps.next();
  while (!step.done) {
    const due = slicer?.next();
    if (due !== undefined) await due;
    step = steps.next();
  }
  return step.value;
}
