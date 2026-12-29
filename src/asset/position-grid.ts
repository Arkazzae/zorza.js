// A grid of positions that meshes share (buildAlignedMesh, PackInput.positionStep). A vertex is stored as
// unorm16 u over its mesh's decode box and the shader computes offset + scale · (u / 65535). With a step s = 2^n,
// offset = k·s and scale = 65535·s, float32 gives fl(fl(u / 65535) · scale) = u·s for all 65,536 codes, so the sum is
// (k + u)·s exactly and two meshes get the same float for one point of the grid. A GPU that fuses the multiply and the
// add keeps the error of u / 65535 instead, at most s / 512, and that error is another for another u: enough for a
// rare pinhole. So meshes share their k where they can, which gives a point one u and the same float however it is
// computed: k = −32,768 for every mesh within 32,768 steps of its origin, else by tiles of that size.
// Exact while |k| and |k + 65535| stay within 2^24.

import { roundStep } from '../core/math/round-step.ts';

/** The most steps from zero at which a float32 still holds every point of the grid. */
const REACH = 16777216;

/** Why `step` cannot be a position step, or null. */
export function positionStepProblem(step: unknown): string | null {
  if (typeof step !== 'number' || !(step > 0) || !Number.isFinite(step)) return `positionStep must be a positive number of metres, got ${String(step)}`;
  let below = 1;
  while (below < step) below *= 2;
  while (below > step) below /= 2;
  return below === step ? null : `positionStep ${step} is not a power of two; the next one below is ${below}`;
}

export interface PositionGrid {
  /** The step the mesh takes: the one asked for, times the power of two that lets its box fit into 65,535 steps. */
  step: number;
  /** The decode box: positions are offset + scale · unorm16. */
  offset: [number, number, number];
  scale: [number, number, number];
}

/**
 * The first step k of the decode box of a mesh that spans the steps `lo` to `hi` (at most 65,535 apart): the box round
 * the origin where the mesh fits it, else that of the tile its middle is in, else its own corner.
 */
export function gridCorner(lo: number, hi: number): number {
  if (lo >= -32768 && hi <= 32767) return -32768;
  const tile = Math.round((lo + hi) / 65536) * 32768 - 32768;
  return lo < tile || hi > tile + 65535 ? lo : tile;
}

/** The grid of a mesh whose vertices span `lo` to `hi`. */
export function positionGrid(lo: ArrayLike<number>, hi: ArrayLike<number>, asked: number): PositionGrid {
  for (let step = asked; ; step *= 2) {
    const offset: [number, number, number] = [0, 0, 0];
    let fits = true;
    for (let c = 0; c < 3; c++) {
      // The box holds every vertex, so that it can pin a mesh's ranges.
      const from = Math.floor(lo[c] / step), to = Math.ceil(hi[c] / step), k = gridCorner(from, to);
      if (to - from > 65535 || k < -REACH || k + 65535 > REACH) fits = false;
      offset[c] = k * step + 0;
    }
    if (fits) return { step, offset, scale: [65535 * step, 65535 * step, 65535 * step] };
  }
}

/** A coordinate as the grid holds it. */
export const onGrid = (value: number, step: number): number => roundStep(value / step) * step + 0;
