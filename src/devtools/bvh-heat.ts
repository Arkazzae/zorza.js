// The BVH traversal view: what a batch of GI rays visited, as a picture. The counting happens in the ray shader of
// zorzajs/gi/rays when it is made with `stats: true`, a diagnostic variant of its own, which reference timings leave
// out. This module only maps the counters, four words a ray.
import { fail } from '../core/assert.ts';

/** What `zorzajs/gi/rays` gives back (GpuRayHits): `stats` holds visits, triangle tests, deepest stack and 0 per ray. */
export interface RayStats {
  readonly count: number;
  readonly stats: Uint32Array | null;
}

/** Which counter of a ray to map. */
export type BvhCounter = 'visits' | 'triangles' | 'depth';

/** One counter of a batch of rays laid out in rows. */
export interface BvhImage {
  width: number;
  height: number;
  /** The counter per ray; NaN past the last ray. */
  values: Float32Array;
  max: number;
  /** Mean over the rays. */
  mean: number;
  unit: string;
}

const UNITS: Readonly<Record<BvhCounter, string>> = {
  visits: 'nodes visited per ray', triangles: 'triangle tests per ray', depth: 'deepest traversal stack per ray',
};

/** Lays the rays of `hits` out `width` to a row, in ray order, with the value of `counter` at each. */
export function bvhHeat(hits: RayStats, width: number, counter: BvhCounter = 'visits'): BvhImage {
  const { count, stats } = hits;
  if (stats === null) fail('bvhHeat: the rays were traced without counters; make them with createGpuRays(device, scene, { stats: true })');
  if (stats.length < count * 4) fail(`bvhHeat: ${stats.length} counters do not cover ${count} rays of 4`);
  if (!(Number.isInteger(width) && width >= 1)) fail(`bvhHeat: width must be a whole number from 1, not ${width}`);
  if (!(counter in UNITS)) fail(`bvhHeat: unknown counter '${counter}'`);
  const at = counter === 'visits' ? 0 : counter === 'triangles' ? 1 : 2;
  const height = Math.max(1, Math.ceil(count / width)), values = new Float32Array(width * height).fill(NaN);
  let max = 0, sum = 0;
  for (let ray = 0; ray < count; ray++) {
    const v = stats[ray * 4 + at];
    values[ray] = v;
    sum += v;
    if (v > max) max = v;
  }
  return { width, height, values, max, mean: count > 0 ? sum / count : 0, unit: UNITS[counter] };
}
