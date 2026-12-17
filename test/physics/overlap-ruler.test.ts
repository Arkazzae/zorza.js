// worldSolids, the part of the independent overlap ruler (overlap-ruler.ts)
// that reads a physics World. The measure itself is the benchmark's and is
// tested in test/bench/overlap.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureOverlaps, worldSolids } from './overlap-ruler.ts';
import { World } from '../../src/physics/world.ts';
import * as S from '../../src/physics/shapes.ts';

/** Required accuracy of the measure: well under the 0.05 mm the reports need. */
const TOL = 1e-6;
const close = (got: number, want: number, msg: string, tol = TOL): void => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${(got * 1000).toFixed(6)} mm, want ${(want * 1000).toFixed(6)} mm`);

function axisAngle(x: number, y: number, z: number, a: number): [number, number, number, number] {
  const l = Math.hypot(x, y, z), s = Math.sin(a / 2) / l;
  return [x * s, y * s, z * s, Math.cos(a / 2)];
}

test('worldSolids reads the colliders of a World from their final poses', () => {
  const w = new World();
  // A static slab with its top at y = 0, a disc whose shape is offset from its body origin, sunk 0.3 mm into the slab,
  // and a box resting 0.2 mm into another box (rotated about y).
  w._createBody({ type: 'static', shape: S.boxShape(2, 0.1, 2), position: [0, -0.05, 0] });
  w._createBody({ shape: S.cylinderShape(0.0195, 0.0033), shapePosition: [0.01, 0, 0], position: [-0.01, 0.00165 - 0.0003, 0] });
  w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0.5, 0.1, 0.5] });
  w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0.5, 0.3 - 0.0002, 0.5], quaternion: axisAngle(0, 1, 0, 0.4) });
  const { solids, dynamic, body } = worldSolids(w);
  assert.equal(solids.length, 4);
  assert.deepEqual(dynamic, [false, true, true, true]);
  assert.deepEqual(body, [0, 1, 2, 3]);
  close(solids[1]!.c[0], 0, 'disc shape centre x');
  const r = measureOverlaps(solids, dynamic);
  close(r.maxDepth, 0.0003, 'disc in slab');
  assert.deepEqual(r.over, { '0.1mm': 2, '0.5mm': 0, '1mm': 0 });
});
