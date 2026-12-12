import type { FrameQueue, Stats } from '../../src/index.ts';

export interface Observation {
  frame: number;
  view: number | null;
  now: number;
  intervalMs: number | null;
  wallMs: number;
  cpuMs: number;
  updateMs: number;
  renderMs: number;
  gpuMs: number | null;
  arrivedOn: number | null;
  readback: 'fresh' | 'stale' | 'missing';
  drawCalls: number;
  triangles: number;
  lightClusterEntries: number;
  geometryClusters: number | null;
}

export type Metric = 'intervalMs' | 'wallMs' | 'cpuMs' | 'updateMs' | 'renderMs' | 'gpuMs';
export const metrics: Metric[] = ['intervalMs', 'wallMs', 'cpuMs', 'updateMs', 'renderMs', 'gpuMs'];
export const display = (ms: number | null) => ms === null ? '—' : ms.toFixed(2);

/** Same zero-based rank as engine.stats. Only sort when reporting. Never count an absent sample as zero. */
export function percentiles(rows: readonly Observation[], metric: Metric) {
  const values = rows.map(r => r[metric]).filter((n): n is number => n !== null && Number.isFinite(n)).sort((a, b) => a - b);
  const at = (p: number) => values[Math.floor(p * values.length)] ?? null;
  return { count: values.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

/** A small, serializable diagnostic window. Built-in rolling means can still include the preceding shot. */
export function profiler() {
  const rows: Observation[] = [];
  function record(now: number, wallMs: number, s: Stats, view: number | null = 0, geometryClusters: number | null = null) {
    const previous = rows.at(-1);
    const row: Observation = {
      frame: s.frame, view, now, intervalMs: previous ? now - previous.now : null, wallMs,
      cpuMs: s.cpuMs.total, updateMs: s.cpuMs.update, renderMs: s.cpuMs.render,
      gpuMs: null, arrivedOn: null, readback: 'missing',
      drawCalls: s.drawCalls, triangles: s.triangles, lightClusterEntries: s.clusterEntries, geometryClusters,
    };
    if (rows.length === 240) rows.shift();
    rows.push(row);
    const origin = s.gpuSampleFrame, slot = s.gpuSampleView, ms = s.gpuMs.total;
    if (s.timestampQuery && origin && slot != null && Number.isFinite(ms) && ms > 0) {
      // The result belongs to an earlier draw. Repeated readbacks and results predating a cut stay out.
      const source = rows.findLast(r => r.frame === origin && r.view === slot);
      if (source && source.gpuMs === null) {
        source.gpuMs = ms;
        source.arrivedOn = row.frame;
        row.readback = 'fresh';
      } else row.readback = 'stale';
    }
    return row;
  }
  return { rows, record, reset() { rows.length = 0; } };
}

/**
 * Call step once per animation callback. A full queue skips that callback without advancing the simulation.
 * The next accepted draw includes the skipped interval. Pausing or hiding instead freezes both clocks.
 */
export function playback(queue: FrameQueue | undefined, draw: (elapsedMs: number, playheadMs: number) => Stats,
  clock: () => number = performance.now.bind(performance)) {
  const profile = profiler();
  let elapsed = 0, playhead = 0, previous: number | null = null, minimumMs = 0;
  let paused = false, hidden = false, stopped = false, fenced = queue?.available === true;
  function reset() { previous = null; profile.reset(); }
  function step(now: number, view: number | null = 0) {
    if (paused || hidden || stopped || !Number.isFinite(now) || now < 0
      || (previous !== null && (now <= previous || now - previous < minimumMs))) return false;
    function submit() {
      const dt = previous === null ? 0 : now - previous;
      previous = now;
      elapsed += dt;
      playhead += dt;
      const start = clock();
      const stats = draw(elapsed, playhead);
      profile.record(now, clock() - start, stats, view);
    }
    if (queue && fenced) {
      const wait = queue.trySubmit(submit);
      if (!wait) {
        if (!queue.available) stopped = true;
        return false;
      }
      void wait.then(status => {
        if (status === 'lost' || status === 'destroyed') stopped = true;
        if (status === 'unavailable' && fenced) { fenced = false; reset(); }
      });
    } else submit();
    return true;
  }
  return {
    step, profile, reset,
    get time() { return playhead; },
    get stopped() { return stopped; },
    pause(value: boolean) { if (paused !== value) { paused = value; reset(); } },
    hide(value: boolean) { if (hidden !== value) { hidden = value; reset(); } },
    seek(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError('invalid playhead');
      playhead = ms;
      reset();
    },
    pace(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError('invalid frame interval');
      if (minimumMs !== ms) { minimumMs = ms; reset(); }
    },
  };
}
