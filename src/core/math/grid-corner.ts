// The corner that meshes on one grid of positions share, and which steps a grid may have. Why: src/asset/position-grid.ts.

/**
 * The first step k of the decode box of a mesh that spans the steps `lo` to `hi` (at most 65,535 apart): the box round
 * the origin where the mesh fits it, else that of the tile its middle is in, else its own corner.
 */
export function gridCorner(lo: number, hi: number): number {
  if (lo >= -32768 && hi <= 32767) return -32768;
  const tile = Math.round((lo + hi) / 65536) * 32768 - 32768;
  return lo < tile || hi > tile + 65535 ? lo : tile;
}

/** Why `step` cannot be a position step, or null. */
export function positionStepProblem(step: unknown): string | null {
  if (typeof step !== 'number' || !(step > 0) || !Number.isFinite(step)) return `positionStep must be a positive number of metres, got ${String(step)}`;
  let below = 1;
  while (below < step) below *= 2;
  while (below > step) below /= 2;
  return below === step ? null : `positionStep ${step} is not a power of two; the next one below is ${below}`;
}
