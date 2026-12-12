// GPU timing's readback is the one frame-loop path that allocates (ARCHITECTURE §1): WebGPU's mapAsync returns a
// promise and getMappedRange a new ArrayBuffer every readback, and reading that buffer takes a view. What the engine
// itself may add is pinned here. The fake buffer hands back a thenable that keeps its callback and the same mapped
// bytes every time, so the API's own objects are left out and a frame counts only the engine's: one Uint32Array.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../render/fakes.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { afterSubmitTimer, createGpuTimer, resolveTimer } from '../../src/gpu/timestamps.ts';
import { measureFrameAllocations } from '../support/frame-allocations.ts';

const PASSES = 8;

test('a GPU timing readback allocates one view of the mapped range and nothing else of the engine', (t) => {
  // Pass p ran from p ms to p + 0.25 ms (u64 nanoseconds as two u32 words).
  const mapped = new ArrayBuffer(PASSES * 16);
  const words = new Uint32Array(mapped);
  for (let p = 0; p < PASSES; p++) { words[p * 4] = p * 1e6; words[p * 4 + 2] = p * 1e6 + 250_000; }
  let pending: (() => void) | null = null;
  const thenable = { then(ok: () => void) { pending = ok; } };
  const buffer = () => ({ mapAsync: () => thenable, getMappedRange: () => mapped, unmap() {}, destroy() {} });
  const device = { createBuffer: buffer, createQuerySet: () => ({ destroy() {} }) } as unknown as GPUDevice;
  const encoder = { resolveQuerySet() {}, copyBufferToBuffer() {} } as unknown as GPUCommandEncoder;
  const timer = createGpuTimer(device, createMemory(), true, PASSES);
  const frame = (n: number): void => {
    for (let i = 0; i < n; i++) {
      timer.frameTag = 0.75;
      resolveTimer(timer, encoder, timer.samples + 1);
      afterSubmitTimer(timer);
      // The map resolves before the next frame, so every frame reads back.
      pending!();
    }
  };

  // What one Uint32Array over an existing buffer takes, measured the same way.
  const ring = new Array<Uint32Array>(16);
  const view = measureFrameAllocations((n) => { for (let i = 0; i < n; i++) ring[i & 15] = new Uint32Array(mapped); }, Infinity, { frames: 100_000 });
  const read = measureFrameAllocations(frame, view.perFrame + 4, { frames: 100_000, settleMs: 20_000 });
  t.diagnostic(`${read.perFrame.toFixed(2)} B a readback; a view takes ${view.perFrame.toFixed(2)} B`);
  assert.ok(read.settled, `${read.perFrame.toFixed(2)} B a readback in window ${read.window} of ${read.windows}, against ${view.perFrame.toFixed(2)} B for a view`);
  assert.ok(timer.samples >= 400_000, `${timer.samples} readbacks`);
  for (let p = 0; p < PASSES; p++) assert.equal(timer.ms[p], 0.25);
  assert.equal(timer.sampleFrame, timer.samples);
  assert.equal(timer.sampleTag, 0.75);
  assert.equal(timer.spanMs, (PASSES - 1) + 0.25);
});
