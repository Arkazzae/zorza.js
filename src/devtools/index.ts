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
export { inspectShaders } from './shaders.ts';
export type { ShaderDeclaration, ShaderEvent, ShaderInspector, ShaderReport, ShaderVariant, UnexpectedVariant } from './shaders.ts';
export type { VariantTraits } from './shader-features.ts';
export { readCanvas } from './read-canvas.ts';
export { createCapture, readReplay, replayCapture, REPLAY_FORMAT, REPLAY_VERSION } from './replay.ts';
export type {
  Capture, CheckpointResult, ReplayCaptureOptions, ReplayCheckpoint, ReplayFile, ReplayFrame, ReplayHost, ReplayImage, ReplayMeta,
  ReplayResult, UnreproducibleKind,
} from './replay.ts';
export type { Overlay, OverlayOptions } from './ui.ts';
export { inspectMemory, diffMemory } from '../gpu/memory-inspector.ts';
export type {
  MemoryCounter, MemoryDiff, MemoryGroup, MemoryInspector, MemoryOwner, MemoryOwnerChange, MemoryOwnerGroup, MemoryResource, MemorySnapshot,
} from '../gpu/memory-inspector.ts';
export { createFrameDebugger } from './frame-debugger.ts';
export type { CapturedAttachment, CaptureRequest, FrameCapture, FrameCaptureOptions, FrameDebugger, FrameDebuggerOptions } from './frame-debugger.ts';
export { freezeCulling, REJECTION_COLOURS } from './culling.ts';
export type { Bound, CulledItem, FrozenCulling, Rejection, RejectionReason } from './culling.ts';
export { bvhHeat } from './bvh-heat.ts';
export type { BvhCounter, BvhImage, RayStats } from './bvh-heat.ts';
export { createDiagnostics } from './diagnostics.ts';
export type { Diagnostics, DiagnosticView } from './diagnostics.ts';
export { DIAGNOSTICS } from './diag-types.ts';
export type { DiagnosticImage, DiagnosticKind, DiagnosticOptions, HistoryState } from './diag-types.ts';
export { batchBreak, featureNames, FRAME_FORMAT, FRAME_VERSION } from './frame-record.ts';
export type {
  BatchBreak, DrawKey, FrameAttachment, FrameBinding, FrameDraw, FrameObject, FramePass, FrameRecording, FrameResource, FrameViewInfo,
} from './frame-record.ts';

/** Loads the overlay and shows `trace` in it. */
export async function openOverlay(trace: Trace, options?: OverlayOptions): Promise<Overlay> {
  return (await import('./ui.ts')).openOverlay(trace, options);
}
