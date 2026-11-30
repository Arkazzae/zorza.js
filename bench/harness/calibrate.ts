// Fixed reference workloads, run in the benchmark page right before and right
// after the measured windows of every launch, with the frame loop paused:
//
//   CPU: the same arithmetic loop on the page's main thread (the thread every
//        engine's frame runs on), timed with performance.now(). It slows down
//        when that thread lands on an efficiency core, when other processes
//        take the performance cores, or when the clocks drop.
//   GPU: the same compute dispatch on a device of its own, timed with
//        timestamp queries. It slows down when another process uses the GPU
//        or when the GPU clocks drop.
//
// The driver compares both with the best values of the session (or the quiet
// reference taken by --strict) and marks the launch dirty when they drift.
// Nothing here runs during a measured window.

const CPU_ITERATIONS = 2_000_000;
const GPU_GROUPS = 1024;
const GPU_LOOP = 4096;
const GPU_BURST = 12;

export interface Calibration {
  /** CPU loop, ms per repetition, after a 60 ms warm-up. */
  cpuMs: number[];
  /** GPU dispatch, ms per dispatch (from a burst of back-to-back dispatches) per repetition, from timestamp queries; null without WebGPU timestamps. */
  gpuMs: number[] | null;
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

interface GpuRig { device: GPUDevice; pipeline: GPUComputePipeline; bind: GPUBindGroup; query: GPUQuerySet; resolve: GPUBuffer; read: GPUBuffer }
let rig: Promise<GpuRig | null> | null = null;

async function makeRig(): Promise<GpuRig | null> {
  if (typeof navigator === 'undefined' || !navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter();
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

/** One pass of GPU_BURST back-to-back dispatches (long enough for the GPU to reach its working clocks); ms per dispatch. */
async function gpuDispatch(r: GpuRig): Promise<number> {
  const enc = r.device.createCommandEncoder();
  const pass = enc.beginComputePass({ timestampWrites: { querySet: r.query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } });
  pass.setPipeline(r.pipeline);
  pass.setBindGroup(0, r.bind);
  for (let i = 0; i < GPU_BURST; i++) pass.dispatchWorkgroups(GPU_GROUPS);
  pass.end();
  enc.resolveQuerySet(r.query, 0, 2, r.resolve, 0);
  enc.copyBufferToBuffer(r.resolve, 0, r.read, 0, 16);
  r.device.queue.submit([enc.finish()]);
  await r.read.mapAsync(GPUMapMode.READ);
  const t = new BigUint64Array(r.read.getMappedRange());
  const ms = Number(t[1] - t[0]) / 1e6 / GPU_BURST;
  r.read.unmap();
  return ms;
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
  let gpuMs: number[] | null = null;
  if (r) {
    // GPU warm-up likewise: 60 ms of bursts, so the GPU has reached its working clock.
    const g0 = performance.now();
    while (performance.now() - g0 < 60) await gpuDispatch(r);
    gpuMs = [];
    for (let i = 0; i < reps; i++) gpuMs.push(await gpuDispatch(r));
  }
  return { cpuMs, gpuMs };
}
