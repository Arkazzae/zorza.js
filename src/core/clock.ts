// Frame clock. In real-time mode dt comes from rAF timestamps (clamped so a
// stalled tab does not explode the simulation); in fixed mode every frame
// advances exactly `fixedDt`, which makes screenshots reproducible.

export interface Clock {
  /** Seconds since start (simulation time). */
  time: number;
  /** Seconds of the last step. */
  dt: number;
  /** Frames stepped so far. */
  frame: number;
  /** Wall-clock interval of the last frame in ms (0 in fixed mode before the second frame). */
  frameMs: number;
  /** When > 0, every step advances exactly this many seconds. */
  fixedDt: number;
  /** Upper bound on a real-time step. */
  maxDt: number;
  lastNow: number;
}

export function createClock(fixedDt = 0, maxDt = 0.1): Clock {
  return { time: 0, dt: 0, frame: 0, frameMs: 0, fixedDt, maxDt, lastNow: -1 };
}

/** Advance by one frame; `now` is a DOMHighResTimeStamp in ms. */
export function tick(c: Clock, now: number): void {
  c.frameMs = 0;
  if (Number.isFinite(now) && now >= 0 && now >= c.lastNow) {
    if (c.lastNow >= 0) c.frameMs = now - c.lastNow;
    c.lastNow = now;
  }
  if (c.fixedDt > 0) {
    c.dt = c.fixedDt;
    c.time = (c.frame + 1) * c.fixedDt;
  } else {
    c.dt = Math.min(c.frameMs * 0.001, c.maxDt);
    c.time += c.dt;
  }
  c.frame++;
}
