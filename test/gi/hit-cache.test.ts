// The producer caches each probe ray's primary hit. These tests hold the incremental, cached grid to a fresh producer
// built with the same final poses and lights: after every drain both must have the same bits.
import assert from 'node:assert/strict';
import test from 'node:test';
import { box } from '../../src/asset/primitives.ts';
import { createDiffuseGi, type DiffuseGi, type DiffuseGiLight, type DiffuseGiMesh, type DiffuseGiOptions } from '../../src/gi/index.ts';

type Pose = { position: number[]; rotation?: number[] };

const quad = { positions: [-3, 0, -3, -3, 0, 3, 3, 0, -3, 3, 0, 3], indices: [0, 1, 2, 2, 1, 3] };
// Index order matters to the cache rules: movers sit before and after the static meshes they occlude.
const meshes: DiffuseGiMesh[] = [
  { ...box(0.6, 0.6, 0.6), albedo: [0.2, 0.6, 0.9] },
  { ...quad, albedo: [0.7, 0.7, 0.7] },
  { ...box(0.1, 2, 3), albedo: [0.8, 0.1, 0.05], emission: [0.2, 0.02, 0.01] },
  { ...box(0.08, 1.6, 1.4), albedo: [0, 0, 0] },
  { ...quad, albedo: [0.4, 0.4, 0.4], doubleSided: true },
];
const start: Pose[] = [
  // Resting on the floor: its bottom face lies in the floor's plane.
  { position: [0.5, 0.3, 0.2] },
  { position: [0, 0, 0] },
  { position: [-1.6, 1, 0], rotation: [0, 0.1, 0, 0.995] },
  { position: [0.6, 0.8, -0.9], rotation: [0, 0.38, 0, 0.925] },
  { position: [0, 2.4, 0], rotation: [1, 0, 0, 0] },
];
const point: DiffuseGiLight = { kind: 'point', position: [0.8, 1.6, 0.9], intensity: 12, range: 6 };
const sun: DiffuseGiLight = { kind: 'directional', direction: [0.3, -1, -0.4], intensity: 1.5, color: [1, 0.9, 0.8] };

function options(poses: readonly Pose[], lights: readonly DiffuseGiLight[], raysPerProbe = 48): DiffuseGiOptions {
  return {
    // The bottom probe layer lies on the floor, so cached hits include the skin's zero-distance front hits.
    bounds: { min: [-1.8, 0, -1.4], max: [1.8, 2.2, 1.4] }, size: [5, 4, 4], raysPerProbe, maxRayDistance: 9,
    meshes: meshes.map((mesh, i) => ({ ...mesh, position: poses[i].position, rotation: poses[i].rotation })), lights,
  };
}

function drain(gi: DiffuseGi, budget: number): number {
  let rays = 0;
  while (gi.pendingProbes > 0) rays += gi.update(budget).rays;
  return rays;
}

function assertFresh(gi: DiffuseGi, poses: readonly Pose[], lights: readonly DiffuseGiLight[], label: string): void {
  const fresh = createDiffuseGi(options(poses, lights)).bake();
  assert.deepEqual(gi.grid.irradiance, fresh.irradiance, `${label}: irradiance`);
  assert.deepEqual(gi.grid.visibility, fresh.visibility, `${label}: visibility`);
}

test('cached primary hits reproduce a fresh solve bit for bit across light and mesh moves', () => {
  const poses = start.map(pose => ({ ...pose }));
  const lights: DiffuseGiLight[] = [point, sun];
  const gi = createDiffuseGi(options(poses, lights));
  gi.bake();
  assertFresh(gi, poses, lights, 'initial');
  const move = (index: number, position: number[], rotation?: number[]): void => {
    gi.setMeshTransform(index, position, rotation);
    poses[index] = { position, rotation: rotation ?? poses[index].rotation };
  };
  const light = (index: number, value: DiffuseGiLight): void => {
    gi.setLight(index, value);
    lights[index] = value;
  };
  const steps: [string, () => void][] = [
    ['light moved', () => light(0, { ...point, position: [-0.7, 1.2, 0.4] })],
    ['sun turned', () => light(1, { ...sun, direction: [-0.5, -1, 0.2] })],
    ['box slides on the floor', () => move(0, [-0.4, 0.3, 0.5])],
    ['box lifted into the probes', () => move(0, [0, 1.1, 0], [0.2, 0.3, 0.1, 0.92])],
    ['partition rotated in place', () => move(3, [0.6, 0.8, -0.9], [0, -0.2, 0, 0.98])],
    ['ceiling lowered', () => move(4, [0, 1.9, 0])],
    ['same pose again', () => move(2, [-1.6, 1, 0], [0, 0.1, 0, 0.995])],
    ['floor and wall moved with the light', () => {
      move(1, [0, -0.05, 0]);
      move(2, [-1.4, 1, 0.3], [0, 0.05, 0, 0.999]);
      light(0, { ...point, position: [1.2, 0.5, -0.8] });
    }],
    ['box returns to rest', () => move(0, [0.5, 0.3, 0.2])],
  ];
  for (const [label, step] of steps) {
    step();
    drain(gi, 7);
    assertFresh(gi, poses, lights, label);
  }

  // Probes solved at different epochs: moves land between partial updates, and one mesh moves more often between
  // two solves of a probe than the pose history keeps.
  for (let round = 0; round < 6; round++) {
    move(3, [0.6 - 0.2 * round, 0.8, -0.9 + 0.3 * round], [0, 0.38 - 0.1 * round, 0, 0.925]);
    gi.update(9);
    light(0, { ...point, position: [0.8 - 0.3 * round, 1.6, 0.9] });
    gi.update(5);
    if (round === 3) for (let k = 0; k < 20; k++) move(0, [0.1 * k - 1, 0.3, -0.5]);
  }
  drain(gi, 11);
  assertFresh(gi, poses, lights, 'interleaved moves');
  gi.bake();
  assertFresh(gi, poses, lights, 'bake after drain');
});

test('a light change retraces no primary rays and a far move retraces only what it can reach', () => {
  const poses = start.map(pose => ({ ...pose }));
  const lights = [point, sun];
  const gi = createDiffuseGi(options(poses, lights));
  const probes = gi.grid.irradiance.length / 18, primaries = probes * gi.raysPerProbe;
  gi.bake();
  lights[0] = { ...point, position: [-0.3, 1.8, -0.6] };
  gi.setLight(0, lights[0]);
  const lightRays = drain(gi, 16);
  const fresh = createDiffuseGi(options(poses, lights));
  // Same hits and lights, so the same shadow rays: the cached drain differs by exactly the primary rays.
  assert.equal(fresh.update(probes).rays - lightRays, primaries);

  // The partition moves far outside the grid: only rays it stopped, or whose path to the maximum distance crosses
  // either of its boxes, are traced again.
  poses[3] = { ...poses[3], position: [40, 0.8, 0] };
  gi.setMeshTransform(3, poses[3].position);
  const meshRays = drain(gi, 16);
  const after = createDiffuseGi(options(poses, lights));
  const uncached = after.update(probes).rays;
  assert.ok(meshRays < uncached - primaries / 2, `${meshRays} rays against ${uncached} uncached`);
  assertFresh(gi, poses, lights, 'partition removed');
});
