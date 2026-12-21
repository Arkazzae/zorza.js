// The optional entry `zorzajs/devtools`: frame traces and the GPU memory inspector. The engine never imports it, and
// the overlay arrives on its own.
import type { Overlay, OverlayOptions } from './ui.ts';
import type { Trace } from './trace.ts';

export { createTrace, CPU_PHASES, GPU_PASSES, TRACE_MARKS } from './trace.ts';
export type {
  CpuPhase, GpuPass, SampleResult, SkippedCallback, Trace, TraceCounters, TraceFrame, TraceMark, TraceMeta, TraceOptions, TraceSample,
  TraceSpan, TraceStats,
} from './trace.ts';
export { findSpike, frameCost, nearbyOrdinary, statistics, summarize } from './statistics.ts';
export type { Summary, TraceStatistics } from './statistics.ts';
export { exportTrace, readTrace, TRACE_FORMAT, TRACE_VERSION } from './export.ts';
export type { TraceFile } from './export.ts';
export { attach, watchQueue } from './attach.ts';
export type { Attachment } from './attach.ts';
export type { Overlay, OverlayOptions } from './ui.ts';
export { inspectMemory, diffMemory } from '../gpu/memory-inspector.ts';
export type {
  MemoryCounter, MemoryDiff, MemoryGroup, MemoryInspector, MemoryOwner, MemoryOwnerChange, MemoryOwnerGroup, MemoryResource, MemorySnapshot,
} from '../gpu/memory-inspector.ts';

/** Loads the overlay and shows `trace` in it. */
export async function openOverlay(trace: Trace, options?: OverlayOptions): Promise<Overlay> {
  return (await import('./ui.ts')).openOverlay(trace, options);
}
