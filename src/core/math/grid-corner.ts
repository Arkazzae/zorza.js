// The corner that meshes on one grid of positions share. Why they share it: src/asset/position-grid.ts.

/**
 * The first step k of the decode box of a mesh that spans the steps `lo` to `hi` (at most 65,535 apart): the box round
 * the origin where the mesh fits it, else that of the tile its middle is in, else its own corner.
 */
export function gridCorner(lo: number, hi: number): number {
  if (lo >= -32768 && hi <= 32767) return -32768;
  const tile = Math.round((lo + hi) / 65536) * 32768 - 32768;
  return lo < tile || hi > tile + 65535 ? lo : tile;
}
