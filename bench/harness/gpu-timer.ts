// One GPU timer for every WebGPU engine, so no engine's own profiler (which
// each measure different spans) decides the comparison. Installed before any
// engine creates its device:
//   - requestDevice adds 'timestamp-query' when the adapter has it (enabling a
//     feature changes nothing else);
//   - while active, every render and compute pass that does not already carry
//     timestampWrites gets a begin/end write into queries unique to this window;
//   - drain resolves and maps the query pages after the last measured frame.
// Per frame: span includes gaps, busy merges overlapping intervals, and the
// pass sum counts overlaps once per pass. The timer only wraps descriptors
// during the GPU phase, so the frame CPU, throughput and heap measurements stay
// separate from query allocation and readback.

import { renderPassRecord, trackAttachmentViews, type RenderPassRecord } from './gpu-attachments.ts';

const QUERIES_PER_PAGE = 2048;
const ATTACHMENT_FRAMES = 3;

export interface PassTiming {
  spanMs: number;
  busyMs: number;
  sumMs: number;
  firstNs: bigint;
}

/** Reconcile the GPU clock intervals after readback. A missing pair invalidates the frame. */
export function summarizePassTimestamps(values: ArrayLike<bigint>): PassTiming | null {
  if (values.length === 0 || values.length % 2 !== 0) return null;
  const intervals: { start: bigint; end: bigint }[] = [];
  let sum = 0n;
  for (let i = 0; i < values.length; i += 2) {
    const start = values[i], end = values[i + 1];
    if ((start === 0n && end === 0n) || end < start) return null;
    intervals.push({ start, end });
    sum += end - start;
  }
  intervals.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);

  const firstNs = intervals[0].start;
  let start = firstNs, end = intervals[0].end, busy = 0n;
  for (let i = 1; i < intervals.length; i++) {
    const next = intervals[i];
    if (next.start > end) {
      busy += end - start;
      start = next.start;
      end = next.end;
    } else if (next.end > end) end = next.end;
  }
  busy += end - start;
  return { spanMs: Number(end - firstNs) / 1e6, busyMs: Number(busy) / 1e6, sumMs: Number(sum) / 1e6, firstNs };
}

interface QueryPage {
  querySet: GPUQuerySet;
  resolve: GPUBuffer;
  read: GPUBuffer;
}

type PassRecord = RenderPassRecord | { kind: 'compute'; label: string };
export interface PassFrame {
  frame: number;
  passes: (PassRecord & { startMs: number; endMs: number })[];
}

interface FrameQueries {
  frame: number;
  first: number;
  passes: PassRecord[] | null;
  complete: boolean;
}

export interface GpuTimer {
  available: boolean;
  active: boolean;
  captureViews: boolean;
  /** Completed samples for each frame in ms. */
  spans: number[];
  busy: number[];
  sums: number[];
  readonly skipped: number;
  skippedReasons: { untrackedPass: number; unavailableTimestamp: number };
  passesLastFrame: number;
  passFrame: PassFrame | null;
  beginWindow(): void;
  beginFrame(frame: number): void;
  endFrame(): void;
  /** Resolves timestamps for the whole window after the final measured submit. */
  drain(): Promise<void>;
}

export function installGpuTimer(): GpuTimer {
  const skippedReasons = { untrackedPass: 0, unavailableTimestamp: 0 };
  const timer: GpuTimer = {
    available: false, active: false, captureViews: true,
    spans: [], busy: [], sums: [], skippedReasons, passesLastFrame: 0, passFrame: null,
    get skipped() { return skippedReasons.untrackedPass + skippedReasons.unavailableTimestamp; },
    beginWindow, beginFrame, endFrame, drain,
  };
  if (typeof GPUAdapter === 'undefined') return timer;
  const readView = trackAttachmentViews(() => timer.captureViews);
  let device: GPUDevice | null = null;
  const pages: QueryPage[] = [];
  const frames: (FrameQueries & { count: number })[] = [];
  let queryCount = 0;
  let attachmentFrames = 0;
  let current: FrameQueries | null = null;

  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, desc?: GPUDeviceDescriptor) {
    const features = [...(desc?.requiredFeatures ?? [])];
    if (this.features.has('timestamp-query') && !features.includes('timestamp-query')) features.push('timestamp-query');
    const d = await requestDevice.call(this, { ...desc, requiredFeatures: features });
    if (!device && d.features.has('timestamp-query')) {
      device = d;
      timer.available = true;
    }
    return d;
  };

  const encoders = new WeakSet<GPUCommandEncoder>();
  const createEncoder = GPUDevice.prototype.createCommandEncoder;
  GPUDevice.prototype.createCommandEncoder = function (this: GPUDevice, desc?: GPUCommandEncoderDescriptor) {
    const enc = createEncoder.call(this, desc);
    if (current && this === device) encoders.add(enc);
    return enc;
  };

  function timestamps(encoder: GPUCommandEncoder, desc?: GPUComputePassDescriptor): GPUComputePassTimestampWrites | null {
    if (!current || !device) return null;
    if (!encoders.has(encoder) || desc?.timestampWrites) {
      current.complete = false;
      return null;
    }
    const pageIndex = Math.floor(queryCount / QUERIES_PER_PAGE);
    const first = queryCount % QUERIES_PER_PAGE;
    const size = QUERIES_PER_PAGE * 8;
    const page = pages[pageIndex] ??= {
      querySet: device.createQuerySet({ type: 'timestamp', count: QUERIES_PER_PAGE }),
      resolve: device.createBuffer({ size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
      read: device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
    };
    queryCount += 2;
    return { querySet: page.querySet, beginningOfPassWriteIndex: first, endOfPassWriteIndex: first + 1 };
  }

  const beginRenderPass = GPUCommandEncoder.prototype.beginRenderPass;
  GPUCommandEncoder.prototype.beginRenderPass = function (this: GPUCommandEncoder, desc: GPURenderPassDescriptor) {
    const timestampWrites = timestamps(this, desc);
    if (!timestampWrites) return beginRenderPass.call(this, desc);
    let colors = desc.colorAttachments;
    if (current?.passes) {
      // Some engines provide an iterable. Materialize it once for both the record and WebGPU.
      colors = Array.isArray(colors) ? colors : [...colors];
      current.passes.push(renderPassRecord(desc.label ?? '', colors as (GPURenderPassColorAttachment | null)[], desc.depthStencilAttachment, readView));
    }
    return beginRenderPass.call(this, { ...desc, colorAttachments: colors, timestampWrites });
  };
  const beginComputePass = GPUCommandEncoder.prototype.beginComputePass;
  GPUCommandEncoder.prototype.beginComputePass = function (this: GPUCommandEncoder, desc?: GPUComputePassDescriptor) {
    const timestampWrites = timestamps(this, desc);
    if (!timestampWrites) return beginComputePass.call(this, desc);
    current?.passes?.push({ kind: 'compute', label: desc?.label ?? '' });
    return beginComputePass.call(this, { ...desc, timestampWrites });
  };

  function beginWindow(): void {
    for (const page of pages) {
      page.querySet.destroy();
      page.resolve.destroy();
      page.read.destroy();
    }
    pages.length = 0;
    timer.spans.length = 0; timer.busy.length = 0; timer.sums.length = 0;
    skippedReasons.untrackedPass = 0; skippedReasons.unavailableTimestamp = 0;
    timer.passesLastFrame = 0; timer.passFrame = null;
    current = null;
    frames.length = 0;
    queryCount = 0;
    attachmentFrames = 0;
  }

  function beginFrame(frame: number): void {
    current = { frame, first: queryCount, passes: attachmentFrames < ATTACHMENT_FRAMES ? [] : null, complete: true };
  }

  function endFrame(): void {
    if (!current) return;
    const sample = current;
    current = null;
    const count = queryCount - sample.first;
    timer.passesLastFrame = count / 2;
    if (!sample.complete) { skippedReasons.untrackedPass++; return; }
    if (count === 0) return;
    frames.push({ ...sample, count });
    if (sample.passes) attachmentFrames++;
  }

  async function drain(): Promise<void> {
    if (!device || frames.length === 0) return;
    const usedPages = pages.slice(0, Math.ceil(queryCount / QUERIES_PER_PAGE));
    const sizes = usedPages.map((_, index) => Math.min(QUERIES_PER_PAGE, queryCount - index * QUERIES_PER_PAGE));
    const enc = device.createCommandEncoder();
    for (let i = 0; i < usedPages.length; i++) {
      const page = usedPages[i], count = sizes[i];
      enc.resolveQuerySet(page.querySet, 0, count, page.resolve, 0);
      enc.copyBufferToBuffer(page.resolve, 0, page.read, 0, count * 8);
    }
    device.queue.submit([enc.finish()]);
    const maps = await Promise.allSettled(usedPages.map(page => page.read.mapAsync(GPUMapMode.READ)));
    try {
      const results = usedPages.map((page, index) => maps[index].status === 'fulfilled'
        ? new BigUint64Array(page.read.getMappedRange(0, sizes[index] * 8))
        : null);
      for (const frame of frames) {
        const values = new BigUint64Array(frame.count);
        for (let i = 0; i < values.length; i++) {
          const index = frame.first + i;
          values[i] = results[Math.floor(index / QUERIES_PER_PAGE)]?.[index % QUERIES_PER_PAGE] ?? 0n;
        }
        const sample = summarizePassTimestamps(values);
        if (!sample) { skippedReasons.unavailableTimestamp++; continue; }
        timer.spans.push(sample.spanMs);
        timer.busy.push(sample.busyMs);
        timer.sums.push(sample.sumMs);
        if (frame.passes && timer.passFrame === null) {
          timer.passFrame = { frame: frame.frame, passes: frame.passes.map((pass, index) => ({
            ...pass, startMs: Number(values[index * 2] - sample.firstNs) / 1e6,
            endMs: Number(values[index * 2 + 1] - sample.firstNs) / 1e6,
          })) };
        }
      }
    } finally {
      for (let i = 0; i < usedPages.length; i++) {
        if (maps[i].status === 'fulfilled') usedPages[i].read.unmap();
      }
    }
  }

  return timer;
}
