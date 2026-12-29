// The engine side of recording one frame: the public frame methods of one engine object are wrapped, so that a
// recorder can begin before a frame and end after it, under engine.start too. What the frame debugger and the
// diagnostic views share. Nothing of the tool's own throws into the game's frame: it rejects the request instead.
import type { Engine, Scene, ViewList } from '../engine.ts';
import { fail } from '../core/assert.ts';
import { override } from './frame-session.ts';

/** The taps of one engine. `R` asks for a recording, `T` is what one gives. */
export interface FrameTap<R, T> {
  /** The scene the last frame call drew, and its view list (null for a single camera). */
  readonly scene: Scene | null;
  readonly list: ViewList | null;
  /** True inside `capture`, whose recording only its own `draw` can end. */
  readonly busy: boolean;
  /** Records the one frame `draw` draws. */
  capture(draw: () => void, request: R): T;
  /** Records the next frame the game draws. */
  next(request: R): Promise<T>;
  /** Rejects the requests `owns` picks, waiting or being recorded. */
  drop(owns: (request: R) => boolean, why: string): void;
  /** Puts the methods back and rejects what still waits or is being recorded. */
  detach(): void;
}

interface Waiting<R, T> {
  readonly request: R;
  resolve(value: T): void;
  reject(error: unknown): void;
}

/** The recording under way. */
interface Recording<R, T> {
  readonly request: R;
  readonly end: () => T;
  /** Whose promise it answers; null for `capture`, which returns or throws. */
  readonly waiting: Waiting<R, T> | null;
  /** `engine.stats.frame` before it. */
  readonly before: number;
  /** Why `capture` must throw, when something else ended its recording. */
  dropped: Error | null;
}

/** An abandoned result may be a promise that fails for the same reason: nobody is left to hear it. */
function discard(value: unknown): void {
  (value as { catch?: (handler: () => void) => void } | null)?.catch?.(() => {});
}

/** Recorders attached to each engine. */
const taps = new WeakMap<Engine, number>();

/** Whether a frame debugger or diagnostics are attached to `engine`: their wrappers run in every frame it draws. */
export function recorded(engine: Engine): boolean {
  return (taps.get(engine) ?? 0) > 0;
}

/** `begin` starts a recording and returns the call that ends it; `gone` is the error of a request made too late. */
export function tapFrames<R, T>(engine: Engine, begin: (request: R) => () => T, gone: string): FrameTap<R, T> {
  let live = true;
  let scene: Scene | null = null, list: ViewList | null = null;
  let pending: Waiting<R, T>[] = [];
  let open: Recording<R, T> | null = null;

  const start = (request: R, waiting: Waiting<R, T> | null): Recording<R, T> => {
    if (!live) throw new Error(gone);
    if (open !== null) fail('capture: a frame is being recorded');
    list = null;
    const before = engine.stats.frame;
    return open = { request, end: begin(request), waiting, before, dropped: null };
  };

  const close = (recording: Recording<R, T>): T => {
    open = null;
    return recording.end();
  };

  /** Ends a recording that gives nothing, and says why to whoever waits for it. */
  const abandon = (recording: Recording<R, T>, why: unknown): void => {
    try { discard(close(recording)); } catch { /* `why` is the one to tell */ }
    if (recording.waiting !== null) recording.waiting.reject(why);
    else recording.dropped = why as Error;
  };

  /** Ends the recording of a frame of the game's and answers its request. */
  const settle = (recording: Recording<R, T>): void => {
    if (engine.stats.frame === recording.before) {
      const what = engine.destroyed ? 'the engine was destroyed' : scene?.destroyed ? 'the scene was destroyed' : null;
      abandon(recording, new Error(`capture: no frame was drawn${what === null ? '' : `, because ${what} during it`}`));
      return;
    }
    try { recording.waiting!.resolve(close(recording)); } catch (error) { recording.waiting!.reject(error); }
  };

  /** Starts the recording the oldest request asks for, if it can; a request that cannot start is rejected. */
  const serve = (): Recording<R, T> | null => {
    const waiting = open === null ? pending.shift() : undefined;
    if (waiting === undefined) return null;
    try { return start(waiting.request, waiting); } catch (error) { waiting.reject(error); return null; }
  };

  const capture = (draw: () => void, request: R): T => {
    const recording = start(request, null);
    let drawn = false;
    try {
      draw();
      drawn = true;
    } finally {
      // The error of draw() is the one to see.
      if (!drawn && open === recording) abandon(recording, null);
    }
    if (recording.dropped !== null) throw recording.dropped;
    return close(recording);
  };

  /** Runs `draw`, recording it when a request waits. */
  const answering = (draw: () => void): void => {
    const recording = serve();
    if (recording === null) { draw(); return; }
    try {
      draw();
    } catch (error) {
      if (open === recording) abandon(recording, error);
      throw error;
    }
    if (open === recording) settle(recording);
  };

  taps.set(engine, (taps.get(engine) ?? 0) + 1);
  const undo = [
    override(engine, 'frame', frame => (s, camera, now, update) => {
      scene = s;
      answering(() => frame(s, camera, now, update));
    }),
    override(engine, 'frameViews', frameViews => (s, views, now, update) => {
      scene = s;
      answering(() => { list = views; frameViews(s, views, now, update); });
    }),
    override(engine, 'start', run => (s, camera, update, after) => {
      if (open === null) scene = s;
      // The loop draws without the engine's public methods: its update opens the recording and `after` ends it.
      run(s, camera, (dt, time) => {
        if (open === null) {
          scene = s;
          const recording = serve();
          // The loop skips `after` when the update destroys the scene or the engine, stops or throws. The microtask
          // runs when the animation callback has returned, whatever happened in it.
          if (recording !== null) queueMicrotask(() => { if (open === recording) settle(recording); });
        }
        update?.(dt, time);
      }, () => {
        // After start() in the update, the loop calls the new loop's `after` for this same frame.
        if (open !== null && open.waiting !== null) settle(open);
        after?.();
      });
    }),
  ];

  return {
    get scene() { return scene; },
    get list() { return list; },
    get busy() { return open !== null && open.waiting === null; },
    capture,
    next(request) {
      if (!live) return Promise.reject(new Error(gone));
      return new Promise((resolve, reject) => pending.push({ request, resolve, reject }));
    },
    drop(owns, why) {
      for (const p of pending) if (owns(p.request)) p.reject(new Error(why));
      pending = pending.filter(p => !owns(p.request));
      if (open !== null && owns(open.request)) abandon(open, new Error(why));
    },
    detach() {
      if (!live) return;
      live = false;
      taps.set(engine, taps.get(engine)! - 1);
      if (open !== null) abandon(open, new Error(gone));
      for (const off of undo) off();
      for (const p of pending) p.reject(new Error(gone));
      pending = [];
      scene = null;
      list = null;
    },
  };
}
