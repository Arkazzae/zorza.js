// Seeded random cameras for the rule's parity checks, the same generator as test/cluster-lod/dag.test.ts.
// Kept apart from fixtures.ts so a browser page can use it without loading the mesh generators.
import type { ClusterLodInstance, ClusterLodView } from '../selector.ts';

/** mulberry32: every run sees the same meshes, cameras and thresholds. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

export interface RandomCase {
  readonly view: ClusterLodView;
  readonly instance?: ClusterLodInstance;
  readonly tau: number;
}

/** Bounds of a mesh as a centre and the half diagonal of its box. */
export function meshExtent(positions: Float32Array): { centre: number[]; size: number } {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  positions.forEach((x, i) => { min[i % 3] = Math.min(min[i % 3], x); max[i % 3] = Math.max(max[i % 3], x); });
  return { centre: [0, 1, 2].map(a => (min[a] + max[a]) / 2), size: Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2 };
}

/**
 * A random camera, instance and τ around a mesh of the given extent, as in the DAG test: 40% get a rotated,
 * nonuniformly scaled and translated instance, 15% are orthographic, distances span 0.2 to 300 radii and τ spans
 * 0.05 to 64 pixels.
 */
export function randomCase(random: () => number, centre: readonly number[], size: number): RandomCase {
  const between = (a: number, b: number) => a + (b - a) * random(), logBetween = (a: number, b: number) => Math.exp(between(Math.log(a), Math.log(b)));
  const unit = () => { const z = between(-1, 1), a = between(0, 2 * Math.PI), r = Math.sqrt(1 - z * z); return [r * Math.cos(a), r * Math.sin(a), z]; };
  let matrix: number[] | undefined, scale = 1;
  if (random() < 0.4) {
    const [x, y, z] = unit(), angle = between(0, 2 * Math.PI), c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
    const rotation = [t * x * x + c, t * x * y + s * z, t * x * z - s * y, t * x * y - s * z, t * y * y + c, t * y * z + s * x,
      t * x * z + s * y, t * y * z - s * x, t * z * z + c];
    const scales = [logBetween(0.3, 3), logBetween(0.3, 3), logBetween(0.3, 3)];
    scale = Math.max(...scales);
    matrix = [...rotation.slice(0, 3).map(v => v * scales[0]), 0, ...rotation.slice(3, 6).map(v => v * scales[1]), 0,
      ...rotation.slice(6, 9).map(v => v * scales[2]), 0, between(-5, 5) * size, between(-5, 5) * size, between(-5, 5) * size, 1];
  }
  const place = (p: number[]) => matrix ? [0, 1, 2].map(a => matrix[a] * p[0] + matrix[4 + a] * p[1] + matrix[8 + a] * p[2] + matrix[12 + a]) : p;
  const radius = size * scale, target = place(centre.map(c => c + between(-0.5, 0.5) * size));
  const direction = unit(), distance = radius * logBetween(0.2, 300), worldCentre = place([...centre]);
  const position = worldCentre.map((c, a) => c + direction[a] * distance);
  const forward = target.map((c, a) => c - position[a]);
  const perspective = random() < 0.85;
  const view: ClusterLodView = {
    position, forward, outputWidth: Math.round(between(320, 2560)), outputHeight: Math.round(between(240, 1440)),
    near: radius * logBetween(1e-4, 1e-1), projection: perspective ? 'perspective' : 'orthographic',
    ...(perspective ? { fovY: between(0.3, 1.8) } : { orthoHeight: radius * logBetween(0.1, 20) }),
  };
  return { view, instance: matrix ? { matrix } : undefined, tau: logBetween(0.05, 64) };
}
