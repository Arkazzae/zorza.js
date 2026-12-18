import type { ClusterLodBounds } from './types.ts';

export type Triangle = readonly [number, number, number];

export function boundsOf(positions: Float32Array, triangles: readonly Triangle[]): ClusterLodBounds {
  if (triangles.length === 0) return { center: [0, 0, 0], radius: 0 };
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const tri of triangles) {
    for (const v of tri) {
      for (let axis = 0; axis < 3; axis++) {
        const p = positions[3 * v + axis];
        min[axis] = Math.min(min[axis], p);
        max[axis] = Math.max(max[axis], p);
      }
    }
  }
  const center: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  let radius = 0;
  for (const tri of triangles) {
    for (const v of tri) {
      radius = Math.max(radius, Math.hypot(positions[3 * v] - center[0], positions[3 * v + 1] - center[1], positions[3 * v + 2] - center[2]));
    }
  }
  return { center, radius: radius * (1 + 4 * Number.EPSILON) };
}
