// GPU times of the passes of a screen pass list on WebGL 2 (zorzajs/pass-times), by EXT_disjoint_timer_query_webgl2.
// Time-elapsed queries cannot nest, and the engine times a whole frame with one, so while pass times are on the frame's
// own query is kept from starting (gl-timer.ts skips a frame whose context has one open): a query of this module's is
// open from the frame's start to its first pass. The engine's passes have no times of their own on WebGL 2.

import { createGlTimer, type GlTimer } from '../../gpu/gl-timer.ts';
import type { GlBase } from '../../gpu/gl.ts';
import type { PassTimingsState } from '../pass-times-state.ts';
import { PASS_TIMERS } from '../pass-timers.ts';

/** What a chain calls around each of its passes (gl/screen-chain.ts Chain.timing). */
export interface GlPassTiming {
  begin(index: number): void;
  end(): void;
}

export interface GlPassTimes extends GlPassTiming {
  /** Called as a frame of the scene begins: `view` is the camera view's destination, or null. */
  frame(view: object | null): void;
  release(): void;
}

/** Frames a view may go undrawn before its queries are deleted: its view list is gone. */
const IDLE = 120;

/** Ends the query a context's pass times hold open. Another scene's may: its frame drew none of its passes. */
const held = new WeakMap<object, () => void>();

interface State {
  readonly timers: readonly GlTimer[];
  /** The passes drawn in the frame being drawn. */
  readonly ran: Uint8Array;
  drawn: number;
}

/** Null where the context has no timer queries. */
export function createGlPassTimes(owner: GlBase, to: PassTimingsState): GlPassTimes | null {
  const { gl } = owner;
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as { readonly TIME_ELAPSED_EXT: GLenum } | null;
  const hold = ext === null ? null : gl.createQuery();
  if (ext === null || hold === null) return null;
  const passes = to.names.length;
  const states = new Map<object, State>(), sums = new Float64Array(PASS_TIMERS.length + passes);
  let current: State | null = null, active: GlTimer | null = null, holding = false, queued = false, frames = 0, released = false;

  const letGo = (): void => {
    if (!holding) return;
    holding = false;
    held.delete(gl);
    if (!owner.lost) gl.endQuery(ext.TIME_ELAPSED_EXT);
  };
  // A frame that draws none of the passes must not leave the query open past its task.
  const afterFrame = (): void => { queued = false; letGo(); };

  function publish(): void {
    sums.fill(0);
    for (const s of states.values()) {
      if (s.drawn < frames - 1) continue;
      for (let p = 0; p < passes; p++) if (s.ran[p] === 1) sums[PASS_TIMERS.length + p] += s.timers[p].spanMs;
    }
    to.set(sums);
  }

  /** Whether a query of any pass has come back. */
  const answered = (): boolean => { for (const s of states.values()) for (const t of s.timers) if (t.samples > 0) return true; return false; };

  const own = {};
  return {
    frame(view) {
      if (released || owner.lost) return;
      const key = view ?? own;
      let s = states.get(key);
      if (s === undefined) {
        const timers: GlTimer[] = [];
        for (let p = 0; p < passes; p++) { const t = createGlTimer(owner); if (t !== null) timers.push(t); }
        s = { timers, ran: new Uint8Array(passes), drawn: 0 };
        states.set(key, s);
      }
      // A frame begins when its first view comes round again, or the single camera.
      if (s === current || s.drawn === frames) frames++;
      // A view list made again draws to new destinations and leaves the old ones' timers behind.
      for (const [other, old] of states) {
        if (old === s || frames - old.drawn <= IDLE) continue;
        for (const t of old.timers) t.destroy();
        states.delete(other);
      }
      if (answered()) publish();
      s.ran.fill(0);
      s.drawn = frames;
      current = s;
      held.get(gl)?.();
      if (gl.getQuery(ext.TIME_ELAPSED_EXT, gl.CURRENT_QUERY) === null) {
        gl.beginQuery(ext.TIME_ELAPSED_EXT, hold);
        holding = true;
        held.set(gl, letGo);
        if (!queued) { queued = true; queueMicrotask(afterFrame); }
      }
    },
    begin(index) {
      letGo();
      const timer = current?.timers[index];
      if (timer === undefined) return;
      current!.ran[index] = 1;
      active = timer;
      timer.begin(frames);
    },
    end() {
      active?.end();
      active = null;
    },
    release() {
      if (released) return;
      released = true;
      letGo();
      for (const s of states.values()) for (const t of s.timers) t.destroy();
      states.clear();
      if (!owner.lost) gl.deleteQuery(hold);
    },
  };
}
