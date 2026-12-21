// Run by alloc.test.ts in a process of its own: recording a frame, with its marks, spans, skips and a late GPU
// result, allocates nothing.
import { CPU_PHASES, createTrace, GPU_PASSES } from '../../src/devtools/trace.ts';
import { createStats } from '../../src/render/stats.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const trace = createTrace({ clock: () => 0 }), stats = createStats();
stats.timestampQuery = true;
stats.gpuSampleView = 0;
stats.gpuMs.total = 3.5;
// Fractions, as timers give them: V8 keeps whole numbers unboxed whatever the code does.
for (const phase of CPU_PHASES) stats.cpuMs[phase] = 0.3;
for (const pass of GPU_PASSES) stats.gpuMs[pass] = 2.5;
stats.renderScale = 0.75;
trace.span('physics').end();
const input = trace.input;

await checkExactHeap('trace recording', (frames) => {
  for (let i = 0; i < frames; i++) {
    const f = ++stats.frame;
    stats.gpuSamples++;
    stats.gpuSampleFrame = f - 2;
    input[0] = f * 16.7;
    input[1] = 1.25;
    input[2] = NaN;
    trace.span('physics').end();
    if ((f & 63) === 0) trace.skip(f);
    trace.commit(stats, 0);
  }
});
if (trace.length !== 240 || trace.at(100).gpuMs !== 3.5) throw new Error('the probe recorded nothing');
