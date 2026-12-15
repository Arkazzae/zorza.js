import type { ViewList } from '../../src/engine.ts';
import { taaJitter } from '../../src/render/taa-math.ts';

/** Check a native-resolution view immediately after drawing it, including the first frame after a cut. */
export function expectViewFrame(
  list: Pick<ViewList, 'framesSince' | 'temporal' | 'rects'>, index: number, frames: number, temporal = true,
): void {
  const count = list.framesSince(index), sample = list.temporal(index);
  if (count !== frames) throw new Error(`view ${index} drew ${count} frames, expected ${frames}`);
  if (!temporal) {
    if (sample !== null) throw new Error(`view ${index} unexpectedly has a temporal history`);
    return;
  }
  const rect = list.rects[index], jitter = new Float32Array(2);
  taaJitter(frames - 1, jitter);
  if (!sample || sample.historyFrames !== frames - 1 || sample.jitterX !== jitter[0] || sample.jitterY !== jitter[1]
    || sample.renderWidth !== rect.width || sample.renderHeight !== rect.height) {
    throw new Error(`view ${index} expected TAA age ${frames - 1}, jitter ${jitter}, ${rect.width}x${rect.height}, got ${JSON.stringify(sample)}`);
  }
}
