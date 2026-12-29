// The cells of the `interior` track and the occluders of the `mountains` track, with the sizes of those fixtures
// (bench/tracks/scenes.ts, which hands in the ground's height), and the world boxes of placements.

import type { Portal } from './portals.ts';

const ROOM = 6, COLS = 8, ROWS = 3, GAP = 1.2, DOOR = 2.2;
/** How far the outer cells reach past the building's hull, for the outer walls. */
const WALL = 0.2;

export interface Building {
  readonly cells: Float32Array;
  readonly portals: Portal[];
  /** The one portal with a door: between rooms (0, 0) and (1, 0). */
  readonly door: number;
}

export function interiorBuilding(): Building {
  const cells = new Float32Array(COLS * ROWS * 6), portals: Portal[] = [];
  let door = -1;
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
    const i = r * COLS + c, x = c * ROOM, z = -r * ROOM;
    cells.set([x - (c === 0 ? WALL : 0), -0.5, z - ROOM - (r === ROWS - 1 ? WALL : 0), x + ROOM + (c === COLS - 1 ? WALL : 0), 3.5, z + (r === 0 ? WALL : 0)], i * 6);
    const mx = x + ROOM / 2, mz = z - ROOM / 2, h = GAP / 2;
    if (r > 0) portals.push({ a: i, b: i - COLS, corners: [mx - h, 0, z, mx + h, 0, z, mx + h, DOOR, z, mx - h, DOOR, z], open: true });
    if (c > 0) {
      if (r === 0 && c === 1) door = portals.length;
      portals.push({ a: i, b: i - 1, corners: [x, 0, mz - h, x, 0, mz + h, x, DOOR, mz + h, x, DOOR, mz - h], open: true });
    }
  }
  return { cells, portals, door };
}

const TILES = 16, TILE = 64, QUADS = 32;

export interface Placed {
  readonly meshes: readonly { readonly min: ArrayLike<number>; readonly max: ArrayLike<number> }[];
  /** As a fixture's static set: a mesh index each, and position, uniform scale and quaternion (8 floats each). */
  readonly statics: { readonly count: number; readonly mesh: ArrayLike<number>; readonly trs: ArrayLike<number> };
}

/** Rectangles of `side` metres (a multiple of the 2 m quads), each with the lowest vertex of `height` under it. 8 m keeps a tenth less than 16 m for three times the time. */
export function terrainOccluders(height: (x: number, z: number) => number, side = 16): Float32Array {
  const quad = TILE / QUADS, per = side / quad, cells = TILES * TILE / side, half = TILES * TILE / 2;
  if (!Number.isInteger(per) || !Number.isInteger(cells)) throw new Error(`terrain occluders: ${side} m does not divide the tiles`);
  const out = new Float32Array(cells * cells * 5);
  for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) {
    const x0 = i * side - half, z0 = j * side - half;
    let low = Infinity;
    for (let b = 0; b <= per; b++) for (let a = 0; a <= per; a++) low = Math.min(low, height(x0 + a * quad, z0 + b * quad));
    // The margin covers the rounding of the mesh's quantised vertices.
    out.set([x0, z0, x0 + side, z0 + side, low - 0.02], (j * cells + i) * 5);
  }
  return out;
}

/** World box of each static placement: its mesh's box turned about Y, scaled and moved. */
export function placementBoxes(track: Placed): Float32Array {
  const s = track.statics, out = new Float32Array(s.count * 6);
  for (let i = 0; i < s.count; i++) {
    const t = s.trs, o = i * 8, mesh = track.meshes[s.mesh[i]], scale = t[o + 3];
    const qy = t[o + 5], qw = t[o + 7], cos = 1 - 2 * qy * qy, sin = 2 * qy * qw;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let k = 0; k < 4; k++) {
      const x = (k & 1 ? mesh.max : mesh.min)[0] * scale, z = (k & 2 ? mesh.max : mesh.min)[2] * scale;
      const wx = cos * x + sin * z, wz = -sin * x + cos * z;
      x0 = Math.min(x0, wx); x1 = Math.max(x1, wx); z0 = Math.min(z0, wz); z1 = Math.max(z1, wz);
    }
    out.set([t[o] + x0, t[o + 1] + mesh.min[1] * scale, t[o + 2] + z0, t[o] + x1, t[o + 1] + mesh.max[1] * scale, t[o + 2] + z1], i * 6);
  }
  return out;
}

export interface Chunks {
  readonly count: number;
  readonly boxes: Float32Array;
  readonly of: Int32Array;
}

/** The engine's chunks of these placements: a cell of `size` metres by each box's centre (render/static-merge.ts staticCell). */
export function chunksOf(boxes: Float32Array, size: number): Chunks {
  const n = boxes.length / 6, of = new Int32Array(n), ids = new Map<string, number>(), out: number[] = [];
  for (let i = 0; i < n; i++) {
    const o = i * 6;
    const key = [0, 1, 2].map(k => Math.floor((boxes[o + k] + boxes[o + 3 + k]) * 0.5 / size)).join();
    let c = ids.get(key);
    if (c === undefined) {
      c = ids.size; ids.set(key, c);
      out.push(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity);
    }
    of[i] = c;
    for (let k = 0; k < 3; k++) {
      out[c * 6 + k] = Math.min(out[c * 6 + k], boxes[o + k]);
      out[c * 6 + 3 + k] = Math.max(out[c * 6 + 3 + k], boxes[o + 3 + k]);
    }
  }
  return { count: ids.size, boxes: Float32Array.from(out), of };
}
