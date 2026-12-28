// The optional entry `zorzajs/devtools`: frame traces and the GPU memory inspector. The engine never imports it, and
// the overlay arrives on its own.
import type { Engine } from '../engine.ts';
import type { Advice, AdvisorHost, AdvisorOptions, AdvisorRun, AdvisorSwitch } from './advisor.ts';
import type { EngineRunOptions, EngineSwitchOptions } from './advisor-host.ts';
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
export type {
  Advice, AdviceFrame, AdvisorCounters, AdvisorHost, AdvisorOptions, AdvisorRun, AdvisorSwitch, Candidate, Finding, FindingStatus,
  QualityDifference, Restore, Retained, Saving, SwitchKind,
} from './advisor.ts';
export type { EngineRunOptions, EngineSwitchOptions } from './advisor-host.ts';

/**
 * Loads the advisor and finds what makes a scene miss its frame budget: candidates from a trace's counters, then the
 * host's switches as paired runs against the original. It applies nothing.
 * @throws {EngineError} For bad options or switches, or a run with the overlay open.
 */
export async function analyzeScene(host: AdvisorHost, options: AdvisorOptions): Promise<Advice> {
  return (await import('./advisor.ts')).analyzeScene(host, options);
}

/**
 * The `run` of an advisor host: resets the application, records the track's frames through a trace and detaches.
 * Dynamic resolution is off while it draws, at the scale the game was drawing on the first call. Attach nothing else to
 * the engine meanwhile.
 * @throws {EngineError} When run, for frames or warmup out of range, or an engine that already has a trace.
 */
export function engineRun(engine: Engine, options: EngineRunOptions): (signal?: AbortSignal) => Promise<AdvisorRun> {
  const held = { scale: null };
  return async signal => (await import('./advisor-host.ts')).runEngine(engine, options, held, signal);
}

/** The switches a live engine offers, and for each of the others why it has none. */
export async function engineSwitches(engine: Engine, options?: EngineSwitchOptions): Promise<AdvisorSwitch[]> {
  return (await import('./advisor-host.ts')).createEngineSwitches(engine, options);
}

/** Loads the advisor and writes its report as text. */
export async function adviceText(advice: Advice): Promise<string> {
  return (await import('./advisor-report.ts')).adviceText(advice);
}

/**
 * Loads the advisor and reads an advice file, from its text or the parsed value.
 * @throws {EngineError} For text that is not JSON, another format or version, or a missing part.
 */
export async function readAdvice(json: unknown): Promise<Advice> {
  return (await import('./advisor-report.ts')).readAdvice(json);
}
