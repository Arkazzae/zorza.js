// Fixed reference workloads, run in the benchmark page right before and right
// after the measured windows of every launch, with the frame loop paused:
//
//   CPU: the same arithmetic loop on the page's main thread (the thread every
//        engine's frame runs on), timed with performance.now(). It slows down
//        when that thread lands on an efficiency core, when other processes
//        take the performance cores, or when the clocks drop.
//   GPU: the same compute dispatch on a device of its own, timed with
//        timestamp queries. It slows down when another process uses the GPU
//        or when the GPU clocks drop. Each timed burst follows an untimed
//        lead-in burst twice its size in the same submission, so it starts on
//        a GPU already at its working clock: a fast GPU that idles between
//        readbacks (AMD RDNA 4 drops its clocks within a few ms) would
//        otherwise spend a fixed ramp-up of ~2 ms inside every short sample,
//        and the per-dispatch time would depend on the burst size, not on the
//        GPU's speed.
//
// The driver compares both with the best values of the session (or the quiet
// reference taken by --strict) and marks the launch dirty when they drift.
// Nothing here runs during a measured window.

const CPU_ITERATIONS = 2_000_000;
const GPU_GROUPS = 1024;
const GPU_LOOP = 4096;
const GPU_BURST = 12;
const GPU_MAX_BURST = 768;
const GPU_MIN_BURST_MS = 2;
const GPU_WARMUP_MS = 500;
const GPU_WARMUP_BURST_MS = 25;
/** Untimed dispatches before each timed burst, as a multiple of the burst (see the header). */
export const GPU_LEAD_IN = 2;

export interface Calibration {
  /** CPU loop, ms per repetition, after a 60 ms warm-up. */
  cpuMs: number[];
  /** GPU dispatch, ms per dispatch (from a burst of back-to-back dispatches) per repetition, from timestamp queries; null without WebGPU timestamps. */
  gpuMs: number[] | null;
  /** `burst` dispatches per timed sample, each after `leadIn` × burst untimed ones (GPU_LEAD_IN). */
  gpuReference: { burst: number; leadIn: number; warmupMs: number; samplesMs: number[] } | null;
}

let sink = 0;

function cpuLoop(): number {
  const t0 = performance.now();
  let x = 1.000001, acc = 0;
  for (let i = 0; i < CPU_ITERATIONS; i++) {
    x = x * 1.0000001 + 1e-9;
    acc += x * 0.5 - (i & 7);
  }
  sink += acc;
  return performance.now() - t0;
}

export interface GpuRig { device: GPUDevice; pipeline: GPUComputePipeline; bind: GPUBindGroup; query: GPUQuerySet; resolve: GPUBuffer; read: GPUBuffer }
let rig: Promise<GpuRig | null> | null = null;

async function makeRig(): Promise<GpuRig | null> {
  if (typeof navigator === 'undefined' || !navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter || !adapter.features.has('timestamp-query')) return null;
  const device = await adapter.requestDevice({ requiredFeatures: ['timestamp-query'] });
  const module = device.createShaderModule({
    code: `@group(0) @binding(0) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  var x = f32(id.x) * 1e-6 + 1.0;
  for (var i = 0u; i < ${GPU_LOOP}u; i++) { x = fma(x, 0.9999999, 1e-7); }
  out[id.x] = x;
}`,
  });
  const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
  const buffer = device.createBuffer({ size: GPU_GROUPS * 64 * 4, usage: GPUBufferUsage.STORAGE });
  const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }] });
  const query = device.createQuerySet({ type: 'timestamp', count: 2 });
  const resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  return { device, pipeline, bind, query, resolve, read };
}

/**
 * One timed pass of back-to-back dispatches, in ms for the whole burst, after an untimed lead-in pass of
 * GPU_LEAD_IN × burst dispatches in the same command buffer (no idle gap, so the timed pass runs at working clock).
 */
export async function gpuDispatch(r: GpuRig, burst: number): Promise<number> {
  const enc = r.device.createCommandEncoder();
  const lead = enc.beginComputePass();
  lead.setPipeline(r.pipeline);
  lead.setBindGroup(0, r.bind);
  for (let i = 0; i < burst * GPU_LEAD_IN; i++) lead.dispatchWorkgroups(GPU_GROUPS);
  lead.end();
  const pass = enc.beginComputePass({ timestampWrites: { querySet: r.query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } });
  pass.setPipeline(r.pipeline);
  pass.setBindGroup(0, r.bind);
  for (let i = 0; i < burst; i++) pass.dispatchWorkgroups(GPU_GROUPS);
  pass.end();
  enc.resolveQuerySet(r.query, 0, 2, r.resolve, 0);
  enc.copyBufferToBuffer(r.resolve, 0, r.read, 0, 16);
  r.device.queue.submit([enc.finish()]);
  await r.read.mapAsync(GPUMapMode.READ);
  const t = new BigUint64Array(r.read.getMappedRange());
  const ms = Number(t[1] - t[0]) / 1e6;
  r.read.unmap();
  return ms;
}

/** Use device time for warm-up and keep every reference sample above the timer floor. */
export async function measureGpuReference(
  dispatch: (burst: number) => Promise<number>, reps: number,
): Promise<Calibration['gpuReference']> {
  let burst = GPU_BURST;
  let elapsed = await dispatch(burst);
  while (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < GPU_MIN_BURST_MS && burst < GPU_MAX_BURST) {
    burst *= 2;
    elapsed = await dispatch(burst);
  }
  if (!Number.isFinite(elapsed) || elapsed < GPU_MIN_BURST_MS) return null;

  // Keep the command queue busy for longer stretches during warm-up, with fewer CPU readbacks.
  let warmBurst = burst, warmupMs = 0;
  while (warmupMs < GPU_WARMUP_MS) {
    warmBurst = Math.max(burst, Math.min(GPU_MAX_BURST, Math.ceil(warmBurst * GPU_WARMUP_BURST_MS / elapsed)));
    elapsed = await dispatch(warmBurst);
    if (!Number.isFinite(elapsed) || elapsed <= 0 || (warmBurst === GPU_MAX_BURST && elapsed < GPU_MIN_BURST_MS)) return null;
    warmupMs += elapsed;
  }

  const samplesMs: number[] = [];
  while (samplesMs.length < reps) {
    elapsed = await dispatch(burst);
    if (!Number.isFinite(elapsed) || elapsed < 0) return null;
    if (elapsed < GPU_MIN_BURST_MS) {
      if (burst === GPU_MAX_BURST) return null;
      burst *= 2;
      // Rebuild the reference at a uniform burst count if warm clocks shortened the samples.
      samplesMs.length = 0;
      continue;
    }
    samplesMs.push(elapsed);
  }
  return { burst, leadIn: GPU_LEAD_IN, warmupMs, samplesMs };
}

export async function calibrate(reps = 5): Promise<Calibration> {
  // Warm-up: keep the thread busy for 60 ms first, so the OS has raised the core's clock (and moved
  // the thread to a fast core if it is going to): what remains slow then is contention or heat.
  const w0 = performance.now();
  while (performance.now() - w0 < 60) cpuLoop();
  const cpuMs: number[] = [];
  for (let i = 0; i < reps; i++) cpuMs.push(cpuLoop());
  rig ??= makeRig().catch(() => null);
  const r = await rig;
  const gpuReference = r ? await measureGpuReference(burst => gpuDispatch(r, burst), reps) : null;
  const gpuMs = gpuReference?.samplesMs.map(ms => ms / gpuReference.burst) ?? null;
  return { cpuMs, gpuMs, gpuReference };
}
