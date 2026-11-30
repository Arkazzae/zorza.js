// One GPU timer for every WebGPU engine, so no engine's own profiler (which
// each measure different spans) decides the comparison. Installed before any
// engine creates its device:
//   - requestDevice adds 'timestamp-query' when the adapter has it (enabling a
//     feature changes nothing else);
//   - while active, every render and compute pass that does not already carry
//     timestampWrites gets a begin/end write into a ring of query slots;
//   - endFrame resolves the frame's queries and maps them back a few frames
//     later.
// Per frame: span = last pass end − first pass begin (passes overlap on tile
// GPUs, the same definition as zorza's stats.gpuMs.total), and the sum of
// pass durations. Inactive by default: wrapping descriptors allocates, so it is
// switched on only for the GPU phase, never during CPU, throughput or heap
// windows.

const SLOTS = 6;
const QUERIES_PER_SLOT = 256;

interface Slot {
  read: GPUBuffer;
  busy: boolean;
  count: number;
}

export interface GpuTimer {
  available: boolean;
  active: boolean;
  /** Completed samples: span and pass-sum in ms. */
  spans: number[];
  sums: number[];
  skipped: number;
  passesLastFrame: number;
  beginFrame(): void;
  endFrame(): void;
  /** Waits for outstanding readbacks. */
  drain(): Promise<void>;
}

export function installGpuTimer(): GpuTimer {
  const timer: GpuTimer = {
    available: false, active: false, spans: [], sums: [], skipped: 0, passesLastFrame: 0,
    beginFrame, endFrame, drain,
  };
  if (typeof GPUAdapter === 'undefined') return timer;
  let device: GPUDevice | null = null;
  let querySet: GPUQuerySet | null = null;
  let resolve: GPUBuffer | null = null;
  const slots: Slot[] = [];
  let slot = -1;
  let used = 0;
  const pending = new Set<Promise<void>>();

  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, desc?: GPUDeviceDescriptor) {
    const features = [...(desc?.requiredFeatures ?? [])];
    if (this.features.has('timestamp-query') && !features.includes('timestamp-query')) features.push('timestamp-query');
    const d = await requestDevice.call(this, { ...desc, requiredFeatures: features });
    if (!device && d.features.has('timestamp-query')) {
      device = d;
      querySet = d.createQuerySet({ type: 'timestamp', count: SLOTS * QUERIES_PER_SLOT });
      resolve = d.createBuffer({ size: SLOTS * QUERIES_PER_SLOT * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      for (let i = 0; i < SLOTS; i++) slots.push({ read: d.createBuffer({ size: QUERIES_PER_SLOT * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), busy: false, count: 0 });
      timer.available = true;
    }
    return d;
  };

  const wrap = (desc: GPURenderPassDescriptor | GPUComputePassDescriptor | undefined): GPURenderPassDescriptor | GPUComputePassDescriptor | undefined => {
    if (!timer.active || slot < 0 || !querySet || (desc && desc.timestampWrites)) return desc;
    if (used + 2 > QUERIES_PER_SLOT) return desc;
    const base = slot * QUERIES_PER_SLOT + used;
    used += 2;
    return { ...desc, timestampWrites: { querySet, beginningOfPassWriteIndex: base, endOfPassWriteIndex: base + 1 } } as GPURenderPassDescriptor;
  };
  const beginRenderPass = GPUCommandEncoder.prototype.beginRenderPass;
  GPUCommandEncoder.prototype.beginRenderPass = function (this: GPUCommandEncoder, desc: GPURenderPassDescriptor) {
    return beginRenderPass.call(this, wrap(desc) as GPURenderPassDescriptor);
  };
  const beginComputePass = GPUCommandEncoder.prototype.beginComputePass;
  GPUCommandEncoder.prototype.beginComputePass = function (this: GPUCommandEncoder, desc?: GPUComputePassDescriptor) {
    return beginComputePass.call(this, wrap(desc) as GPUComputePassDescriptor);
  };

  function beginFrame(): void {
    if (!timer.active || !device) { slot = -1; return; }
    slot = slots.findIndex(s => !s.busy);
    used = 0;
    if (slot < 0) timer.skipped++;
  }

  function endFrame(): void {
    if (slot < 0 || !device || !querySet || !resolve) return;
    const s = slots[slot], first = slot * QUERIES_PER_SLOT, count = used;
    timer.passesLastFrame = count / 2;
    slot = -1;
    if (count === 0) return;
    s.busy = true;
    s.count = count;
    const enc = device.createCommandEncoder();
    enc.resolveQuerySet(querySet, first, count, resolve, first * 8);
    enc.copyBufferToBuffer(resolve, first * 8, s.read, 0, count * 8);
    device.queue.submit([enc.finish()]);
    const p = s.read.mapAsync(GPUMapMode.READ).then(() => {
      const t = new BigUint64Array(s.read.getMappedRange(0, count * 8));
      let lo = 0n, hi = 0n, sum = 0n, ok = 0;
      for (let i = 0; i < count; i += 2) {
        const b = t[i], e = t[i + 1];
        if (b === 0n || e < b) continue;
        if (ok === 0 || b < lo) lo = b;
        if (ok === 0 || e > hi) hi = e;
        sum += e - b;
        ok++;
      }
      s.read.unmap();
      if (ok > 0) { timer.spans.push(Number(hi - lo) / 1e6); timer.sums.push(Number(sum) / 1e6); }
    }).catch(() => { /* device lost or buffer destroyed */ }).finally(() => { s.busy = false; pending.delete(p); });
    pending.add(p);
  }

  async function drain(): Promise<void> {
    await Promise.all([...pending]);
  }

  return timer;
}
