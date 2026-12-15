// Camera lists share the renderer's stats. Temporarily point the TAA entry at the active slot
// so single-camera stats remain parked, including when a view fails to draw.
import type { Stats } from './stats.ts';

type TemporalSample = Stats['taa'] & { renderWidth: number; renderHeight: number };
export interface ViewHistory {
  frames: number;
  lastFrame: number;
  readonly temporal: TemporalSample | null;
}

export function viewHistory(scale: number | undefined): ViewHistory {
  return { frames: 0, lastFrame: -1,
    temporal: scale === undefined ? null : { historyFrames: 0, jitterX: 0, jitterY: 0, renderWidth: 0, renderHeight: 0 } };
}

export function enterView(stats: Stats, history: ViewHistory, taa: { cut(): void } | null, frame: number): Stats['taa'] {
  const saved = stats.taa;
  if (history.temporal !== null) {
    // When another list occupied a frame, shared poses no longer match this slot's history.
    if (!history.frames || frame !== history.lastFrame + 1) taa?.cut();
    stats.taa = history.temporal;
  }
  return saved;
}

export function leaveView(stats: Stats, saved: Stats['taa'], history: ViewHistory): void {
  stats.taa = saved;
  if (history.temporal !== null) {
    history.temporal.renderWidth = stats.renderWidth;
    history.temporal.renderHeight = stats.renderHeight;
  }
}
