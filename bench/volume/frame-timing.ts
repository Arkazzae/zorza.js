import { frames } from '../../examples/lifecycle/harness.ts';

export const cappedSamples = 72;

export async function warmedFrameTiming(paint: (frame: number) => void) {
  const intervals = new Float64Array(cappedSamples);
  const cpu = new Float64Array(cappedSamples);
  let frame = 0, prior = 0;
  await frames(now => {
    const start = performance.now();
    paint(frame);
    if (frame > 0) {
      intervals[frame - 1] = now - prior;
      cpu[frame - 1] = performance.now() - start;
    }
    prior = now;
    return ++frame <= cappedSamples;
  });
  const rank = Math.ceil(0.99 * cappedSamples) - 1;
  return { cappedSamples, cappedP99FrameIntervalMs: intervals.sort()[rank], warmedCpuP99Ms: cpu.sort()[rank] };
}
