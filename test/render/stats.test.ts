import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStats, createStatsHistory, recordFrame, type CpuSplit, type Stats } from '../../src/render/stats.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const SPLITS: readonly (keyof CpuSplit)[] = ['update', 'frame', 'transforms', 'cull', 'sort', 'drawList', 'encode', 'render', 'total', 'shadow', 'cluster', 'lifecycle', 'particles'];
const PASSES = ['main', 'output', 'shadow', 'bloom', 'dof', 'depth', 'glass', 'ambient'] as const;

// A different, repeatable sample per frame and field.
const sample = (f: number, field: number): number => 1 + ((f * 7919 + field * 104729) % 1009) / 97;

function feed(stats: Stats, f: number): void {
  stats.frame = f;
  stats.frameMs = sample(f, 0);
  stats.gpuMs.total = sample(f, 1);
  SPLITS.forEach((k, i) => { stats.cpuMs[k] = sample(f, 2 + i); });
  PASSES.forEach((k, i) => { stats.gpuMs[k] = sample(f, 20 + i); });
}

// Each value from its own pass over the last 240 frames' samples.
function last(f: number, field: number): number[] {
  const xs: number[] = [];
  for (let g = Math.max(1, f - 239); g <= f; g++) xs.push(sample(g, field));
  return xs;
}
const quantile = (xs: number[], p: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
const close = (a: number, b: number, what: string): void => assert.ok(Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b)), `${what}: ${a} against ${b}`);

test('Stats percentiles and means: the last 240 frames, refreshed every 30th frame', () => {
  const stats = createStats(), h = createStatsHistory();
  for (let f = 1; f <= 600; f++) {
    feed(stats, f);
    recordFrame(stats, h);
    if (f % 30 !== 0) continue;
    assert.equal(stats.frameMsP50, quantile(last(f, 0), 0.5));
    assert.equal(stats.frameMsP95, quantile(last(f, 0), 0.95));
    assert.equal(stats.frameMsP99, quantile(last(f, 0), 0.99));
    assert.equal(stats.gpuMsP50, quantile(last(f, 1), 0.5));
    assert.equal(stats.gpuMsP95, quantile(last(f, 1), 0.95));
    close(stats.gpuMsMean, mean(last(f, 1)), `gpuMsMean at ${f}`);
    SPLITS.forEach((k, i) => close(stats.cpuMean[k], mean(last(f, 2 + i)), `cpuMean.${k} at ${f}`));
    PASSES.forEach((k, i) => close(stats.gpuPassMean[k], mean(last(f, 20 + i)), `gpuPassMean.${k} at ${f}`));
    const total = last(f, 2 + SPLITS.indexOf('total'));
    assert.equal(stats.cpuMsP50, quantile(total, 0.5));
    assert.equal(stats.cpuMsP95, quantile(total, 0.95));
    assert.equal(stats.cpuMsMax, Math.max(...total));
  }
});

// One boxed double per refresh is 16 B every 30 frames, 0.53 B/frame.
test('recordFrame allocates nothing, the percentile refresh included', () => {
  const stats = createStats(), h = createStatsHistory();
  let f = 0;
  checkFrameAllocations('recordFrame', (frames) => {
    for (let i = 0; i < frames; i++) {
      f++;
      stats.frame = f;
      stats.frameMs = 16 + (f % 7) * 0.13;
      stats.gpuMs.total = 3.3 + (f % 5) * 0.01;
      stats.cpuMs.total = 1.7 + (f % 11) * 0.01;
      recordFrame(stats, h);
    }
  }, 0.4, { frames: 300_000 });
});
