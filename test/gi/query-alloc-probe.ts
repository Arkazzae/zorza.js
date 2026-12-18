import assert from 'node:assert/strict';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { DiffuseMesh } from '../../src/gi/geometry.ts';
import type { DiffuseGiMesh } from '../../src/gi/types.ts';
import { ProbeRayQuery, ProbeScene } from '../../src/gi/trace/probe.ts';
import { random } from '../../bench/gi/trace/fixtures.ts';

// A float32 crate, a floor that f32 rounds and an exact wall; the probe lies on the floor, so preparing a probe
// takes the rounded-origin test on the first two.
const inputs: DiffuseGiMesh[] = [
  {
    positions: Float32Array.from([0, 0, 0, 0.3, 0, 0, 0, 0.3, 0, 0, 0, 0.3]),
    indices: [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3], albedo: [1, 1, 1], position: [0.5, 0.1, 0.5],
  },
  { positions: [-2, 0.1, -2, 2, 0.1, -2, 2, 0.1, 2, -2, 0.1, 2], indices: [0, 2, 1, 0, 3, 2], albedo: [1, 1, 1] },
  { positions: [-2, 0, 2, 2, 0, 2, 2, 2, 2, -2, 2, 2], indices: [0, 2, 1, 0, 3, 2], albedo: [1, 1, 1] },
];
const meshes = inputs.map(input => new DiffuseMesh(input)), [crate] = meshes, probe = new ProbeScene(meshes, inputs);
const primary = new ProbeRayQuery(probe, meshes.length), shadow = new ProbeRayQuery(probe);
const ray = new Float64Array([0.3, 0.1, -0.7, 0, 0, 0, 6, 0]), next = random(5), position = [0.5, 0.1, 0.5], turn = [0, 0, 0, 1];
let found = 0;
// Keep the fixture RNG's boxed return values outside the measured frames.
const values = Float64Array.from({ length: 2000 * 16 * 3 }, next);
let cursor = 0;
const run = (frames: number): void => {
  for (let frame = 0; frame < frames; frame++) {
    // The crate moves every frame; every fourth frame the scene catches up through sync instead of move.
    position[0] = 0.5 + 0.05 * (frame & 7); turn[1] = 0.1 * (frame & 3); turn[3] = 1;
    crate.setTransform(position, turn);
    if ((frame & 3) === 0) probe.sync();
    else probe.move(0);
    primary.preparePrimary(meshes, ray);
    for (let n = 0; n < 16; n++) {
      ray[3] = values[cursor++ % values.length] - 0.5; ray[4] = values[cursor++ % values.length] - 0.5; ray[5] = values[cursor++ % values.length] - 0.5;
      if (primary.trace(meshes, ray, false)) {
        found++;
        primary.replay(meshes, ray, primary.mesh, primary.record, primary.front, primary.rounded);
      }
      if (shadow.trace(meshes, ray, true)) found++;
    }
  }
};
run(20_000);
assert.ok(found > 0);
await checkExactHeap('GI probe queries', count => run(count * 2), 1000, 'empty');
