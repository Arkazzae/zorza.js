// Walls that lie on the grid's bounds reflect their share of the bounced light, although the bounds are float32 and a
// hit on a wall may round to the far side of one. A white furnace shows it: every face emits 1 and reflects 0.8, so
// with four bounces every lobe of every probe is 1 + 0.8 + 0.8² + 0.8³ + 0.8⁴.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { box } from '../../src/asset/primitives.ts';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiOptions } from '../../src/gi/index.ts';

const FIELD = 1 + 0.8 + 0.8 ** 2 + 0.8 ** 3 + 0.8 ** 4;
type Vector = [number, number, number];

/** A box of `size` seen from inside, its middle at `position`, turned a quarter about y when `turned`. */
function furnace(size: Vector, position: Vector, turned: boolean, min: Vector, max: Vector): DiffuseGiOptions {
  const b = box(size[0], size[1], size[2]);
  const indices = Array.from(b.indices as ArrayLike<number>);
  for (let t = 0; t < indices.length; t += 3) [indices[t + 1], indices[t + 2]] = [indices[t + 2], indices[t + 1]];
  return {
    bounds: { min, max }, size: [3, 3, 3], raysPerProbe: 256, maxRayDistance: 24, bounces: 4, lights: [],
    meshes: [{
      positions: b.positions, indices, albedo: [0.8, 0.8, 0.8], emission: [1, 1, 1], position,
      ...(turned ? { rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] } : {}),
    }],
  };
}

/** A room of 4 m by 4 m from `low` to `high`, on the bounds of its grid. */
const room = (low: number, high: number): DiffuseGiOptions =>
  furnace([4, high - low, 4], [0, (low + high) / 2, 0], false, [-2, low, -2], [2, high, 2]);

function lobes(options: DiffuseGiOptions): { least: number; most: number } {
  let least = Infinity, most = -Infinity;
  for (const value of createDiffuseGi(options).bake().irradiance) { least = Math.min(least, value); most = Math.max(most, value); }
  return { least, most };
}

function full(options: DiffuseGiOptions, what: string): void {
  const { least, most } = lobes(options);
  assert.ok(Math.abs(least - FIELD) < 0.01 && Math.abs(most - FIELD) < 0.01, `${what}: ${least} to ${most}, not ${FIELD}`);
}

test('walls on bounds that float32 rounds inward reflect their share', () => {
  for (const [low, high] of [[0, 2.6], [0, 3.3], [0.1, 2.6], [0.2, 2.7]]) full(room(low, high), `${low} to ${high}`);
});

test('so do the walls of a room that a position or a quarter turn places', () => {
  // The bounds are the sums a game would write for the room it placed.
  const moved: Vector = [0.1 + 1.3, 0.1 + 1.3, 0.2 + 0.1];
  full(furnace([4, 2.6, 4], moved, false, [moved[0] - 2, moved[1] - 1.3, moved[2] - 2], [moved[0] + 2, moved[1] + 1.3, moved[2] + 2]), 'moved');
  full(furnace([4, 2.6, 4], moved, true, [moved[0] - 2, moved[1] - 1.3, moved[2] - 2], [moved[0] + 2, moved[1] + 1.3, moved[2] + 2]), 'turned');
});

test('a point past a bound by less than the lift reflects, one two lifts past stays dark', () => {
  // The lift is a thousandth of the smallest probe spacing, here that of y. A gather point of the ceiling lies one lift
  // under it: half a lift past a grid that ends one and a half under, two lifts past one that ends three under.
  const lift = 1e-3 * 2.6 / 2;
  const least = (under: number): number => lobes(furnace([4, 2.6, 4], [0, 1.3, 0], false, [-2, 0, -2], [2, 2.6 - under * lift, 2])).least;
  // The probes on the walls, a hair under the ceiling, lose a few rays through the edges, hence not the whole field.
  assert.ok(least(1.5) > 3, `half a lift past: ${least(1.5)}`);
  assert.ok(least(3) < 1.1, `two lifts past: ${least(3)}`);
});

test('the dynamic producer gives the same bits', () => {
  const options = room(0.1, 2.6);
  assert.deepEqual(createDynamicDiffuseGi(options).bake().irradiance, createDiffuseGi(options).bake().irradiance);
});
