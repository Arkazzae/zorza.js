// The room of bench/gi (rig.ts) as producer options: a lit wall, two coloured relays behind baffles, a partition and a
// shutter. Examples import only the engine, so the boxes are repeated here.

import { box } from '../../src/asset/primitives.ts';
import type { DiffuseGiMesh, DiffuseGiOptions } from '../../src/gi/index.ts';

type Triple = [number, number, number];

/** `partition` moves the thin partition into the room and lights the blue side instead of the red one. */
export function room(rays: number, partition = false): DiffuseGiOptions & { meshes: DiffuseGiMesh[] } {
  const item = (size: Triple, position: Triple, albedo: Triple): DiffuseGiMesh => ({ ...box(...size), position, albedo });
  return {
    bounds: { min: [-3.8, -0.7, -0.45], max: [3.8, 2.45, 4.35] }, size: [13, 6, 9], raysPerProbe: rays, maxRayDistance: 13,
    meshes: [
      item([8, 3.8, 0.14], [0, 0.6, -0.07], [0.68, 0.68, 0.68]),
      item([0.1, 2.8, 2.8], [-4.3, 0.9, 2.2], [0.82, 0.045, 0.025]),
      item([0.1, 2.8, 2.8], [4.3, 0.9, 2.2], [0.025, 0.065, 0.82]),
      item([0.13, 1, 1.26], [-2.6, 2.05, 2.13], [0, 0, 0]),
      item([0.13, 1, 1.26], [2.6, 2.05, 2.13], [0, 0, 0]),
      item([0.08, 4.5, 5], partition ? [0, 0.75, 2.45] : [0, 7, 2.45], [0, 0, 0]),
      item([0.16, 4.2, 4.8], [-2.35, 7, 2.3], [0, 0, 0]),
    ],
    lights: [{ kind: 'point', position: [partition ? 3.1 : -3.1, 2.4, 2.7], intensity: 30, range: 6.3 }],
  };
}

/**
 * Probes lying on surfaces: the grid's bounds are the inner faces of a floor and two walls, at coordinates f32 does
 * not hold exactly, so the edge and corner probes sit on two or three faces. The sun is behind the two walls, so
 * light on the floor beside them would have come through a wall.
 */
export function corner(rays: number): DiffuseGiOptions & { meshes: DiffuseGiMesh[] } {
  const wall = (size: Triple, position: Triple): DiffuseGiMesh => ({ ...box(...size), position, albedo: [0.8, 0.8, 0.8] });
  return {
    bounds: { min: [-0.7, 0.1, -0.7], max: [0.7, 1.5, 0.7] }, size: [5, 5, 5], raysPerProbe: rays, maxRayDistance: 6,
    meshes: [wall([2, 0.2, 2], [0.1, 0, 0.1]), wall([0.2, 2, 2], [-0.8, 0.8, 0.1]), wall([2, 2, 0.2], [0.1, 0.8, -0.8])],
    lights: [{ kind: 'directional', direction: [0.7, -0.5, 0.5], intensity: 3 }],
    sky: [0, 0, 0],
  };
}

/** Probes inside a closed shell of double-sided sheets: from inside, no light outside it may be seen. */
export function shell(rays: number): DiffuseGiOptions {
  const sheet = (corners: readonly Triple[]): DiffuseGiMesh => ({
    positions: corners.flat(), indices: [0, 1, 2, 0, 2, 3], albedo: [0.8, 0.8, 0.8], doubleSided: true,
  });
  const at = (x: number, y: number, z: number): Triple => [x * 2, y * 2, z * 2];
  return {
    bounds: { min: [-1.7, -1.7, -1.7], max: [1.7, 1.7, 1.7] }, size: [8, 8, 8], raysPerProbe: rays, maxRayDistance: 8,
    meshes: [
      sheet([at(-1, -1, -1), at(-1, -1, 1), at(-1, 1, 1), at(-1, 1, -1)]),
      sheet([at(1, -1, -1), at(1, 1, -1), at(1, 1, 1), at(1, -1, 1)]),
      sheet([at(-1, -1, -1), at(1, -1, -1), at(1, -1, 1), at(-1, -1, 1)]),
      sheet([at(-1, 1, -1), at(-1, 1, 1), at(1, 1, 1), at(1, 1, -1)]),
      sheet([at(-1, -1, -1), at(-1, 1, -1), at(1, 1, -1), at(1, -1, -1)]),
      sheet([at(-1, -1, 1), at(1, -1, 1), at(1, 1, 1), at(-1, 1, 1)]),
    ],
    bounces: 2, sky: [100, 100, 100], lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], intensity: 100 }],
  };
}
