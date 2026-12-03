import type { PScene } from './scenes.ts';

export interface RayAccuracy { tested: number; hitMismatches: number; maxErrorMm: number }

/** Analytic ground truth for rays1000's axis-aligned boxes and moving spheres. */
export function rayAccuracyProbe(scene: PScene, cast: (rays: Float64Array, count: number, maxDist: number, hits: Float64Array) => void) {
  const rays = scene.rays!;
  const indices = [0, 24, 49, 74, 99];
  const batch = new Float64Array(6 * indices.length), hits = new Float64Array(indices.length), ray = new Float64Array(6);
  const accuracy: RayAccuracy = { tested: 0, hitMismatches: 0, maxErrorMm: 0 };
  const observe = (step: number, positions: Float64Array): void => {
    if (step % 60 !== 0) return;
    for (const [i, index] of indices.entries()) {
      rays.ray(step, index, ray);
      batch.set(ray, 6 * i);
    }
    cast(batch, indices.length, rays.maxDist, hits);
    for (let i = 0; i < indices.length; i++) {
      const o = 6 * i;
      let closest = Infinity;
      for (const [j, b] of scene.bodies.entries()) {
        const c = b.dynamic ? positions.subarray(3 * j, 3 * j + 3) : b.p;
        const ox = batch[o] - c[0], oy = batch[o + 1] - c[1], oz = batch[o + 2] - c[2];
        const dx = batch[o + 3], dy = batch[o + 4], dz = batch[o + 5];
        if (b.shape.kind === 'sphere') {
          const dot = ox * dx + oy * dy + oz * dz;
          const ct = ox * ox + oy * oy + oz * oz - b.shape.r * b.shape.r;
          const disc = dot * dot - ct;
          if (disc >= 0 && -dot + Math.sqrt(disc) >= 0) closest = Math.min(closest, Math.max(0, -dot - Math.sqrt(disc)));
        } else if (b.shape.kind === 'box') {
          const origins = [ox, oy, oz], directions = [dx, dy, dz], half = [b.shape.hx, b.shape.hy, b.shape.hz];
          let near = 0, far = rays.maxDist;
          for (let axis = 0; axis < 3; axis++) {
            const origin = origins[axis], dir = directions[axis];
            if (dir === 0) {
              if (Math.abs(origin) > half[axis]) far = -1;
            } else {
              const a = (-half[axis] - origin) / dir, z = (half[axis] - origin) / dir;
              near = Math.max(near, Math.min(a, z));
              far = Math.min(far, Math.max(a, z));
            }
          }
          if (near <= far) closest = Math.min(closest, near);
        } else throw new Error('Analytic ray probe expects boxes and spheres');
      }
      accuracy.tested++;
      const expectedHit = closest <= rays.maxDist, actualHit = hits[i] >= 0;
      if (expectedHit !== actualHit || !Number.isFinite(hits[i])) accuracy.hitMismatches++;
      else if (expectedHit) accuracy.maxErrorMm = Math.max(accuracy.maxErrorMm, 1000 * Math.abs(closest - hits[i]));
    }
  };
  return { observe, accuracy };
}
