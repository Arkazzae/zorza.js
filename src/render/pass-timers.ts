// The GPU passes that are timed, by name. A pass's index in this table is its slot in the timestamp timer
// (gpu/timestamps.ts), and its name is its field in Stats.gpuMs and Stats.gpuPassMean. An engine pass that wants a
// time of its own adds its name at the end of the table and its line to each function below; the types refuse a field
// left out, and test/render/pass-timers.test.ts a line left out. The timer's mask has 32 bits.
//
// The functions name each field: a pass time read or written under a key held in a variable is boxed, every frame.

export const PASS_TIMERS = ['main', 'output', 'shadow', 'bloom', 'dof', 'depth', 'glass', 'ambient'] as const;

export type PassTimer = typeof PASS_TIMERS[number];

export type PassTimes = Record<PassTimer, number>;

/** Stats.gpuMs's pass times from the timer's slots. Allocation-free. */
export function copyPassTimes(to: PassTimes, ms: Float64Array): void {
  to.main = ms[0];
  to.output = ms[1];
  to.shadow = ms[2];
  to.bloom = ms[3];
  to.dof = ms[4];
  to.depth = ms[5];
  to.glass = ms[6];
  to.ambient = ms[7];
}

/** Sample `i` of every pass into `rings`, one ring of `length` samples per pass in the table's order. */
export function recordPassTimes(from: PassTimes, rings: Float64Array, length: number, i: number): void {
  rings[i] = from.main;
  rings[length + i] = from.output;
  rings[2 * length + i] = from.shadow;
  rings[3 * length + i] = from.bloom;
  rings[4 * length + i] = from.dof;
  rings[5 * length + i] = from.depth;
  rings[6 * length + i] = from.glass;
  rings[7 * length + i] = from.ambient;
}

/** Stats.gpuPassMean from the means, which begin at `first` in the table's order. */
export function readPassMeans(to: PassTimes, means: Float64Array, first: number): void {
  to.main = means[first];
  to.output = means[first + 1];
  to.shadow = means[first + 2];
  to.bloom = means[first + 3];
  to.dof = means[first + 4];
  to.depth = means[first + 5];
  to.glass = means[first + 6];
  to.ambient = means[first + 7];
}
