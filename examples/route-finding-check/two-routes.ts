// The room of the route-finding check: 12 × 8 m with a block in the middle, so there is a narrow route north of the
// block (2 m, towards −z) and a wide one south of it (3 m), each with a door. The navigation mesh was prepared by hand
// for agents of radius 0.4 m: its walls stand that far inside the room's.

import { boxShape } from '../../src/physics/shapes.ts';
import type { Body, World } from '../../src/physics/world.ts';
import type { NavMeshData } from '../../src/navigation/index.ts';

export interface FloorRect { readonly x0: number; readonly x1: number; readonly z0: number; readonly z1: number }

const XS = [0.4, 3.6, 5.5, 6.5, 8.4, 11.6], ZS = [0.4, 1.6, 5.4, 7.6];

export const BLOCK: FloorRect = { x0: 4, x1: 8, z0: 2, z1: 5 };
export const OUTER_WALLS: readonly FloorRect[] = [
  { x0: -0.5, x1: 12.5, z0: -0.5, z1: 0 }, { x0: -0.5, x1: 12.5, z0: 8, z1: 8.5 },
  { x0: -0.5, x1: 0, z0: 0, z1: 8 }, { x0: 12, x1: 12.5, z0: 0, z1: 8 },
];
export const DOORS = {
  north: { x0: 5.9, x1: 6.1, z0: 0, z1: 2 },
  south: { x0: 5.9, x1: 6.1, z0: 5, z1: 8 },
} as const satisfies Record<string, FloorRect>;
export type DoorName = keyof typeof DOORS;
export const START: readonly number[] = [1, 0, 3], GOAL: readonly number[] = [11, 0, 3];

/** The mesh as data: one quad per grid cell outside the block; a door is the two edges on either side of its strip. */
export function roomMesh(): NavMeshData {
  const vertices: number[] = [], polygons: number[][] = [];
  for (const z of ZS) for (const x of XS) vertices.push(x, 0, z);
  const at = (i: number, j: number): number => j * XS.length + i;
  for (let j = 0; j + 1 < ZS.length; j++) {
    for (let i = 0; i + 1 < XS.length; i++) {
      if (j === 1 && XS[i] >= XS[1] && XS[i + 1] <= XS[4]) continue;
      polygons.push([at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)]);
    }
  }
  const door = (j: number): number[][] => [[at(2, j), at(2, j + 1)], [at(3, j), at(3, j + 1)]];
  return { vertices, polygons, doors: { north: door(0), south: door(2) } };
}

/** A static box standing on the floor over a rectangle, 2 m high. */
export function wallBody(world: World, r: FloorRect): Body {
  return world.createBody({ type: 'static', shape: boxShape(r.x1 - r.x0, 2, r.z1 - r.z0), position: [(r.x0 + r.x1) / 2, 1, (r.z0 + r.z1) / 2] });
}

/** The floor, the outer walls and the block. */
export function addRoomColliders(world: World): void {
  world.createBody({ type: 'static', shape: boxShape(14, 1, 10), position: [6, -0.5, 4] });
  for (const wall of OUTER_WALLS) wallBody(world, wall);
  wallBody(world, BLOCK);
}
