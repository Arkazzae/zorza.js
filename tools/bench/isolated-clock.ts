/** The blend fixture retains all 72 timed samples in their observed order. */
export function isolatedClockSample(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const sample = value as Record<string, unknown>;
  const clock = sample.clock as { isolated?: unknown; minimumStepMs?: unknown; increments?: unknown } | undefined;
  const complete = (values: unknown): values is number[] => Array.isArray(values) && values.length === 72
    && values.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  const cpu = sample.cpuSamplesMs, intervals = sample.frameIntervalsMs;
  // With 72 frames the nearest-rank p99 is the maximum.
  return clock?.isolated === true
    && typeof clock.minimumStepMs === 'number' && clock.minimumStepMs > 0 && clock.minimumStepMs < 0.1
    && typeof clock.increments === 'number' && Number.isSafeInteger(clock.increments) && clock.increments > 0
    && complete(cpu) && complete(intervals)
    && sample.cpuMeanMs === cpu.reduce((sum, value) => sum + value, 0) / cpu.length
    && sample.cpuP99Ms === Math.max(...cpu) && sample.frameP99Ms === Math.max(...intervals);
}
