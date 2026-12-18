import { TWO_PI, sinCosInto } from '../core/math/deterministic-angle.ts';
import { C, COLLIDER_STRIDE, VERTICES_STRIDE } from './store.ts';
import type { World2D } from './world.ts';

/**
 * Writes the outline of every collider into `out` as segments of four numbers, x0, y0, x1, y1, in metres with +Y up,
 * and returns the segment count. A polygon gives one segment per edge, a circle 16. Writing stops at the last whole
 * segment that fits, so a short `out` gives a partial picture and never throws. Allocates nothing.
 */
export function debugDraw2D(world: World2D, out: Float32Array | Float64Array): number {
  const store = world._store, c = store.colliders, v = store.vertices, rotation = store.rotation;
  let offset = 0;
  for (let i = 0; i < store.colliderSlots.capacity; i++) {
    if (!store.colliderSlots.handles[i]) continue;
    const o = i * COLLIDER_STRIDE, n = c[o + C.count], first = i * VERTICES_STRIDE;
    const segments = n || 16, x = c[o + C.wx], y = c[o + C.wy], radius = c[o + C.radius];
    let px = n ? v[first] : x + radius, py = n ? v[first + 1] : y;
    for (let j = 1; j <= segments; j++) {
      if (offset + 4 > out.length) return offset / 4;
      const k = j % segments;
      let qx: number, qy: number;
      if (n) {
        qx = v[first + k * 2]; qy = v[first + k * 2 + 1];
      } else {
        rotation[0] = k * (TWO_PI / 16); sinCosInto(rotation, 0);
        qx = x + radius * rotation[1]; qy = y + radius * rotation[0];
      }
      out[offset++] = px; out[offset++] = py; out[offset++] = qx; out[offset++] = qy;
      px = qx; py = qy;
    }
  }
  return offset / 4;
}
