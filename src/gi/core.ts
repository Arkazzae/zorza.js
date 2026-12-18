import type { ProbeSchedule } from './schedule.ts';
import type { DiffuseGi, DynamicDiffuseGi } from './types.ts';

/**
 * The solver behind a producer (createDiffuseGiCore in producer.ts), which zorzajs/gi/worker and zorzajs/gi/pool drive
 * probe by probe. Internal: not part of the API.
 */
export interface DiffuseGiCore {
  /** The producer itself: its setters validate and, for the spatial producer, invalidate through `schedule`. */
  producer: DiffuseGi | DynamicDiffuseGi;
  /** The spatial producer's schedule; null for the plain producer. */
  schedule: ProbeSchedule | null;
  /** One bounce source per generation before the last; empty without bounces. */
  sources: readonly Float32Array[];
  /** Generation 0 of one probe: traces, places and publishes it into the grid, the first source and the schedule. */
  solve(probe: number): void;
  /** Bounce generation k ≥ 1 of one probe, from the hits its last solve cached. */
  gather(probe: number, generation: number): void;
  /** Changes to this producer that can invalidate a result. */
  version(): number;
  /** Validated sky snapshot. Only the first skySize() components are in use. */
  sky: Float64Array;
  skySize(): number;
  light(index: number): Float64Array;
  /** Ray queries traced since the last call. */
  takeRays(): number;
}

/** Workers cache only the probes they own, assigned round-robin by index. */
export interface DiffuseGiShare {
  readonly workers: number;
}
