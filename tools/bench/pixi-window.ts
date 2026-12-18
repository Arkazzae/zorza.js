import assert from 'node:assert/strict';

/** Read one complete GPU window and return the median of the 48 measured frames. */
export function readGpuWindow(data: Record<string, any>, name: string, backend: string): number {
  assert.equal(data.name, name);
  assert.equal(data.metric, backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs');
  assert(Array.isArray(data.ms) && data.ms.length === 48 && data.ms.every((t: number) => Number.isFinite(t) && t >= 0));
  if (backend === 'webgpu') {
    assert.equal(data.first.frame, 0);
    const passes = data.first.passes;
    assert(Array.isArray(passes) && passes.some(p => p.kind === 'render'), 'missing WebGPU render pass');
    assert.deepEqual(data.counts, Array(48).fill(passes.length));
    // Busy time is the union of pass intervals. Allow rounding well below one nanosecond.
    for (const window of [data.spans, data.sums]) {
      assert(Array.isArray(window) && window.length === data.ms.length, 'incomplete WebGPU timings');
      for (const [i, t] of window.entries()) {
        const busy: number = data.ms[i];
        assert(Number.isFinite(t) && t >= 0 && busy <= t + 1e-12, 'invalid WebGPU interval');
        if (passes.length === 1) assert(Math.abs(t - busy) <= 1e-12, 'inconsistent single-pass timing');
      }
    }
  }
  const ordered = [...data.ms].sort((a, b) => a - b);
  const value = (ordered[23] + ordered[24]) / 2;
  assert(value > 0, 'GPU median below timer resolution');
  return value;
}
