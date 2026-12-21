// Run samples with chosen timings for the tests of the paired benchmark verdicts.
import type { RunInputs, RunSample } from '../../tools/bench/ab-verdict.ts';

export const INPUTS: RunInputs = {
  browser: 'Chrome/1', adapter: 'vendor gpu', software: false, backend: 'webgpu', width: 1920, height: 1080,
  quality: 'high', renderScale: 1, dynamicResolution: false,
};

/** A run of 100 frames whose every percentile of a window is the value given for it. */
export function sample(cpu: number, gpu: number | null = 8, interval = 16.6, patch: Partial<RunSample> = {}): Omit<RunSample, 'side' | 'pair' | 'phase'> {
  const flat = (v: number): number[] => Array.from({ length: 100 }, () => v);
  return {
    ok: true, inputs: { ...INPUTS }, requested: { cpu: 100, gpu: 100 }, startup: { initMs: 100, buildMs: 200, firstFrameMs: 20 },
    frames: { cpu: flat(cpu), interval: flat(interval), gpu: gpu === null ? null : flat(gpu) },
    counts: { drawCalls: 400, trackedGpuMiB: 100, lateCompiles: 0, gpuErrors: 0 }, ...patch,
  };
}

/** Runs of both sides, pair by pair: `values` gives the CPU ms of each run. */
export function pairs(base: readonly number[], candidate: readonly number[], patch: Partial<RunSample> = {}): RunSample[] {
  return base.flatMap((value, pair): RunSample[] => [
    { ...sample(value), side: 'base', pair, phase: 'ab' },
    { ...sample(candidate[pair], 8, 16.6, patch), side: 'candidate', pair, phase: 'ab' },
  ]);
}
