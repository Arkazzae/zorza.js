// The engine side of recording one frame: the public frame methods of one engine object are wrapped, so that a
// recorder can begin before a frame and end after it, under engine.start too. What the frame debugger and the
// diagnostic views share.
import type { Engine, Scene, ViewList } from '../engine.ts';
import { override } from './frame-session.ts';

/** The taps of one engine. `R` asks for a recording, `T` is what one gives. */
export interface FrameTap<R, T> {
  /** The scene the last frame call drew, and its view list (null for a single camera). */
  readonly scene: Scene | null;
  readonly list: ViewList | null;
  /** True between `begin` and its end. */
  readonly busy: boolean;
  /** Records the one frame `draw` draws. */
  capture(draw: () => void, request: R): T;
  /** Records the next frame the game draws. */
  next(request: R): Promise<T>;
  /** Puts the methods back and rejects what still waits. */
  detach(): void;
}

/** `begin` starts a recording and returns the call that ends it; `gone` is the error of a request made too late. */
export function tapFrames<R, T>(engine: Engine, begin: (request: R) => () => T, gone: string): FrameTap<R, T> {
  let live = true, busy = false;
  let scene: Scene | null = null, list: ViewList | null = null;
  let pending: { request: R; resolve(value: T): void; reject(error: unknown): void }[] = [];

  const start = (request: R): (() => T) => {
    if (!live) throw new Error(gone);
    list = null;
    const end = begin(request);
    busy = true;
    return () => {
      busy = false;
      return end();
    };
  };

  const capture = (draw: () => void, request: R): T => {
    const end = start(request);
    let drawn = false;
    try {
      draw();
      drawn = true;
    } finally {
      if (!drawn) try { end(); } catch { /* the error of draw() is the one to see */ }
    }
    return end();
  };

  /** Runs `draw`, recording it when a request waits. */
  const answering = (draw: () => void): void => {
    const waiting = busy ? undefined : pending.shift();
    if (waiting === undefined) { draw(); return; }
    try {
      waiting.resolve(capture(draw, waiting.request));
    } catch (error) {
      waiting.reject(error);
      throw error;
    }
  };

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
      scene = s;
      // The loop draws without the engine's public methods: its update opens the recording and `after` ends it.
      let end: (() => T) | null = null, waiting: (typeof pending)[number] | undefined;
      run(s, camera, (dt, time) => {
        if (end === null && !busy && (waiting = pending.shift()) !== undefined) {
          scene = s;
          try { end = start(waiting.request); } catch (error) { waiting.reject(error); }
        }
        update?.(dt, time);
      }, () => {
        if (end !== null) {
          const finish = end;
          end = null;
          try { waiting!.resolve(finish()); } catch (error) { waiting!.reject(error); }
        }
        after?.();
      });
    }),
  ];

  return {
    get scene() { return scene; },
    get list() { return list; },
    get busy() { return busy; },
    capture,
    next(request) {
      if (!live) return Promise.reject(new Error(gone));
      return new Promise((resolve, reject) => pending.push({ request, resolve, reject }));
    },
    detach() {
      if (!live) return;
      live = false;
      for (const off of undo) off();
      for (const p of pending) p.reject(new Error(gone));
      pending = [];
      scene = null;
      list = null;
    },
  };
}
