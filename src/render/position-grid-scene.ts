// What only a scene with meshes on a shared grid needs (MeshDesc.positionStep, asset/position-grid.ts), loaded by
// vertex-layout.ts loadPositionGrid so that no other scene carries it. It imports nothing a scene's start holds: a
// bundler would cut those modules into files of their own, which every start then fetches.

import { gridCorner } from '../core/math/grid-corner.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { encodeSteps } from './vertex-layout.ts';

/**
 * On a shared grid the decode box is far wider than the mesh, whose own box stands for it in every cull. A mesh with half
 * of that box is left as it is, for the mesh arena to refuse by name: the static plan reads this first.
 */
export const culled = (m: MeshDesc): MeshDesc => m.positionStep && m.boundsMin && m.boundsMax ? { ...m, aabbMin: m.boundsMin, aabbMax: m.boundsMax } : m;

/**
 * A grid mesh lies inside its decode box, so one moved by one pair of boxes alone is likely to leave it: it would be
 * drawn in one place and culled in another. A morphed mesh may reach outside.
 */
export function checkMesh(m: MeshDesc, where: string, fail: (message: string) => never): void {
  const step = m.positionStep, lo = m.boundsMin, hi = m.boundsMax;
  if (step && lo && hi && !m.morph) {
    for (let k = 0; k < 3; k++) {
      if (!(lo[k] >= m.aabbMin[k] - step && hi[k] <= m.aabbMax[k] + step)) fail(`${where}: bounds outside aabbMin/aabbMax`);
    }
  }
}

/** The bounds of a mesh that is moved, moved with it. */
export const movedBounds = (m: MeshDesc, move: (v: ArrayLike<number>) => number[]): Partial<MeshDesc> | null =>
  m.boundsMin && m.boundsMax ? { boundsMin: move(m.boundsMin), boundsMax: move(m.boundsMax) } : null;

/**
 * For encodeSteps: a merged mesh keeps the grid of the meshes in it. Positions are rounded to multiples of the step in
 * a box of 65,535 of them (of twice as many, and so on, where the box does not fit).
 */
export function mergedBox(meshes: readonly MeshDesc[], units: readonly { readonly mesh: number }[]): Parameters<typeof encodeSteps>[2] {
  let step = Infinity;
  for (const u of units) step = Math.min(step, meshes[u.mesh].positionStep ?? Infinity);
  if (step === Infinity) return undefined;
  return (lo, hi, roundStep) => {
    // One step for all three axes: the meshes', doubled until the widest fits.
    while (lo.some((v, k) => (hi[k] - v) / step > 65534)) step *= 2;
    const snap = (v: number): number => roundStep(v / step) * step;
    const grid = { positionStep: step, boundsMin: lo.map(snap), boundsMax: hi.map(snap) };
    for (let k = 0; k < 3; k++) hi[k] = (lo[k] = gridCorner(grid.boundsMin[k] / step, grid.boundsMax[k] / step) * step) + 65535 * step;
    return grid;
  };
}
