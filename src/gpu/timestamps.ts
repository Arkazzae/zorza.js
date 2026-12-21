// Per-pass GPU timings through timestamp queries, read back through a small
// ring of mappable buffers so the CPU never waits on the GPU. All descriptors
// and callbacks are created once; the only per-frame garbage is what the
// WebGPU API itself returns (the mapAsync promise and the mapped ArrayBuffer).
//
// Optional passes (bloom, depth of field) do not run every frame. A query slot
// that was not written in a frame resolves to zero or to a stale value, so the
// caller sets `frameMask` (bit p: pass p ran) before resolveTimer; the mask is
// stored with the readback slot and passes outside it are skipped, both for
// their own time (reported as 0) and for the frame span. `frameTag` is any
// number the caller wants back with the sample (the dynamic-resolution scale
// the frame was rendered at); it comes back as `sampleTag`.

import type { GpuViewSample } from './gpu-sample.ts';
import type { GpuMemory } from './resources.ts';
import { createBuffer, createQuerySet } from './resources-webgpu.ts';

const RING = 3;

export interface GpuTimer extends GpuViewSample {
  view: number;
  beginNs: number;
  endNs: number;
  dropped: number;
  expired: number;
  readonly onFailed: (() => void)[];
  readonly enabled: boolean;
  readonly passCount: number;
  /** Latest GPU time of each pass in milliseconds (0 until the first readback). */
  readonly ms: Float64Array;
  /**
   * First pass begin to last pass end. Tile GPUs overlap consecutive passes,
   * so this frame span, not the sum of passes, is the frame's GPU time.
   */
  spanMs: number;
  /** Frames whose readback completed. */
  samples: number;
  /** Preallocated `timestampWrites` for each pass (undefined when disabled). */
  readonly writes: (GPURenderPassTimestampWrites | undefined)[];
  querySet: GPUQuerySet | null;
  resolveBuffer: GPUBuffer | null;
  readonly readback: GPUBuffer[];
  readonly busy: Uint8Array;
  readonly onMapped: (() => void)[];
  pendingSlot: number;
  /** Passes that wrote timestamps this frame (bit per pass; default all). */
  frameMask: number;
  /** Caller value recorded with this frame's readback. */
  frameTag: number;
  /** frameTag of the frame whose readback completed last. */
  sampleTag: number;
  readonly slotMask: Uint32Array;
  readonly slotTag: Float64Array;
  /** Originating frame, independent of the dynamic-resolution scale in sampleTag. */
  readonly slotFrame: Float64Array;
  sampleFrame: number;
  /** Set when the engine is destroyed: a readback that completes later is ignored. */
  released: boolean;
}

export function createGpuTimer(device: GPUDevice, mem: GpuMemory, enabled: boolean, passCount: number, view = 0): GpuTimer {
  const timer: GpuTimer = {
    enabled, passCount, ms: new Float64Array(passCount), spanMs: 0, samples: 0,
    writes: [], querySet: null, resolveBuffer: null, readback: [], busy: new Uint8Array(RING), onMapped: [], pendingSlot: -1,
    frameMask: 0xffffffff, view, beginNs: 0, endNs: 0, dropped: 0, expired: 0, onFailed: [], frameTag: 0, sampleTag: 0, slotMask: new Uint32Array(RING), slotTag: new Float64Array(RING), slotFrame: new Float64Array(RING), sampleFrame: 0, released: false,
  };
  for (let i = 0; i < passCount; i++) timer.writes.push(undefined);
  if (!enabled) return timer;
  const count = passCount * 2;
  timer.querySet = createQuerySet(device, mem, { label: 'timestamps', type: 'timestamp', count });
  timer.resolveBuffer = createBuffer(device, mem, 'timestamps.resolve', count * 8, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
  for (let i = 0; i < passCount; i++) {
    timer.writes[i] = { querySet: timer.querySet, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 };
  }
  for (let s = 0; s < RING; s++) {
    const buffer = createBuffer(device, mem, `timestamps.readback${s}`, count * 8, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    timer.readback.push(buffer);
    timer.onMapped.push(() => {
      if (timer.released) return;
      const words = new Uint32Array(buffer.getMappedRange());
      const mask = timer.slotMask[s];
      let first = Infinity, last = -Infinity;
      for (let p = 0; p < passCount; p++) {
        if ((mask & (1 << p)) === 0) { timer.ms[p] = 0; continue; }
        // u64 nanoseconds as two u32 words; doubles keep 53 bits, enough for deltas.
        const t0 = words[p * 4] + words[p * 4 + 1] * 4294967296;
        const t1 = words[p * 4 + 2] + words[p * 4 + 3] * 4294967296;
        const d = (t1 - t0) / 1e6;
        timer.ms[p] = d > 0 && d < 1000 ? d : 0;
        if (t0 < first) first = t0;
        if (t1 > last) last = t1;
      }
      const span = (last - first) / 1e6;
      timer.spanMs = span > 0 && span < 1000 ? span : 0;
      timer.beginNs = timer.spanMs > 0 ? first : 0;
      timer.endNs = timer.spanMs > 0 ? last : 0;
      timer.sampleTag = timer.slotTag[s];
      timer.sampleFrame = timer.slotFrame[s];
      buffer.unmap();
      timer.busy[s] = 0;
      timer.samples++;
    });
    // A device loss or destruction rejects the map; the error channel in gpu.ts reports it.
    timer.onFailed.push(() => {
      if (timer.released) return;
      timer.busy[s] = 0;
      timer.expired++;
    });
  }
  return timer;
}

/** Records the query resolve into `encoder` when a readback slot is free. */
export function resolveTimer(timer: GpuTimer, encoder: GPUCommandEncoder, frame = 0): void {
  timer.pendingSlot = -1;
  if (!timer.enabled) return;
  for (let s = 0; s < RING; s++) {
    if (timer.busy[s] !== 0) continue;
    const size = timer.passCount * 16;
    encoder.resolveQuerySet(timer.querySet!, 0, timer.passCount * 2, timer.resolveBuffer!, 0);
    encoder.copyBufferToBuffer(timer.resolveBuffer!, 0, timer.readback[s], 0, size);
    timer.slotMask[s] = timer.frameMask;
    timer.slotTag[s] = timer.frameTag;
    timer.slotFrame[s] = frame;
    timer.pendingSlot = s;
    return;
  }
  timer.dropped++;
}

/** Call after queue.submit for the frame that resolved. */
export function afterSubmitTimer(timer: GpuTimer): void {
  const s = timer.pendingSlot;
  if (s < 0) return;
  timer.busy[s] = 1;
  timer.readback[s].mapAsync(GPUMapMode.READ).then(timer.onMapped[s], timer.onFailed[s]);
}
