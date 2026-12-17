// Summaries of one measured window of a launch as the report reads them: the CPU split per frame, the frame
// intervals and the GPU timer samples.
import { dist, round } from '../bench/stats.ts';

export interface PhaseResult {
  frames: number;
  update: number[];
  sync: number[];
  render: number[];
  stamps: number[];
  wallMs: number;
  gpu: { span: number[]; busy?: number[]; sum: number[]; skipped: number; skippedReasons?: unknown; passes: number; passFrame?: unknown } | null;
  gpuApi?: { getCurrentTexture: number[]; queueSubmit: number[]; getCurrentTextureCalls: number; queueSubmitCalls: number } | null;
}

export function summarizeCpu(r: PhaseResult): Record<string, unknown> {
  const engine = r.sync.map((s, i) => s + r.render[i]);
  const summary = { update: dist(r.update), sync: dist(r.sync), render: dist(r.render), engine: dist(engine) };
  const api = r.gpuApi;
  if (!api) return summary;
  return {
    ...summary,
    engineWithoutGpuApi: dist(engine.map((ms, i) => Math.max(0, ms - api.getCurrentTexture[i] - api.queueSubmit[i]))),
    gpuApi: {
      getCurrentTexture: dist(api.getCurrentTexture), queueSubmit: dist(api.queueSubmit),
      getCurrentTextureCalls: api.getCurrentTextureCalls, queueSubmitCalls: api.queueSubmitCalls,
    },
  };
}

export function summarizeIntervals(r: PhaseResult): Record<string, unknown> {
  const iv = r.stamps.slice(1).map((t, i) => t - r.stamps[i]);
  const dropped = iv.filter(v => v > 1.5 * (1000 / 60)).length;
  const span = r.stamps[r.stamps.length - 1] - r.stamps[0];
  return { ...dist(iv), dropped, fps: round(((r.stamps.length - 1) / span) * 1000, 2), msPerFrame: round(span / (r.stamps.length - 1), 4) };
}

export function summarizeGpu(r: PhaseResult): Record<string, unknown> | null {
  if (!r.gpu || (r.gpu.span.length === 0 && r.gpu.skipped === 0)) return null;
  return {
    span: dist(r.gpu.span), busy: r.gpu.busy ? dist(r.gpu.busy) : null, passSum: dist(r.gpu.sum),
    samples: r.gpu.span.length, skipped: r.gpu.skipped, skippedReasons: r.gpu.skippedReasons,
    passesPerFrame: r.gpu.passes, passFrame: r.gpu.passFrame ?? null,
  };
}
