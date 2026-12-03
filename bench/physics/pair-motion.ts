import type { World } from '../../src/physics/index.ts';

const THRESHOLDS = [0.000001, 0.00001, 0.0001, 0.001];

export interface PairMotion {
  narrowCalls: number;
  repeated: number;
  below: number[];
}

/**
 * Observe the two proxies loaded by the convex narrow phase. Use the larger
 * shape as the reference frame and bound movement anywhere on the other
 * shape by relative translation plus rotation at its bounding radius.
 */
export function trackPairMotion(w: World): () => PairMotion {
  const c = w.colliders, m = c.worldMat, p = c.worldPos;
  const previous = new Map<string, Float64Array>();
  const current = new Float64Array(12);
  const setProxy = w.setProxy.bind(w);
  let first = -1;
  let narrowCalls = 0, repeated = 0, below = THRESHOLDS.map(() => 0);

  w.setProxy = (proxy, collider): void => {
    setProxy(proxy, collider);
    if (proxy === w.proxyA) first = collider;
    if (proxy !== w.proxyB || first < 0) return;
    let a = first, b = collider;
    first = -1;
    narrowCalls++;
    const ra = w.shapes[c.shape[a]].boundingRadius, rb = w.shapes[c.shape[b]].boundingRadius;
    if (ra < rb || (ra === rb && c.handle[a] > c.handle[b])) [a, b] = [b, a];
    const ap = 3 * a, bp = 3 * b, am = 9 * a, bm = 9 * b;
    const dx = p[bp] - p[ap], dy = p[bp + 1] - p[ap + 1], dz = p[bp + 2] - p[ap + 2];
    for (let i = 0; i < 3; i++) {
      const x = m[am + i], y = m[am + 3 + i], z = m[am + 6 + i];
      current[i] = x * dx + y * dy + z * dz;
      for (let j = 0; j < 3; j++) current[3 + 3 * i + j] = x * m[bm + j] + y * m[bm + 3 + j] + z * m[bm + 6 + j];
    }
    const key = `${c.handle[a]}:${c.handle[b]}`;
    const last = previous.get(key);
    if (!last) { previous.set(key, current.slice()); return; }
    repeated++;
    let translation2 = 0, rotation2 = 0;
    for (let i = 0; i < 12; i++) {
      const d = current[i] - last[i];
      if (i < 3) translation2 += d * d;
      else rotation2 += d * d;
    }
    const movement = Math.sqrt(translation2) + Math.min(ra, rb) * Math.sqrt(rotation2 / 2);
    for (let i = 0; i < THRESHOLDS.length; i++) if (movement < THRESHOLDS[i]) below[i]++;
    last.set(current);
  };
  return () => {
    const sample = { narrowCalls, repeated, below };
    narrowCalls = 0;
    repeated = 0;
    below = THRESHOLDS.map(() => 0);
    return sample;
  };
}
