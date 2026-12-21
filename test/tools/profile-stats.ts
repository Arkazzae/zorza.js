import { createStats, type Stats } from '../../src/render/stats.ts';

/** Engine stats of frame `frame`, on a device with a GPU timer whose results the test hands in itself. */
export function traceStats(frame: number): Stats {
  const stats = createStats();
  stats.frame = frame;
  stats.cpuMs.total = 2;
  return stats;
}
